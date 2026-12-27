// Staging only: the isolated network namespace contains no host Ollama or other network interface.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareOllama } from '../../deploy/ollama.mts';
import { mock, spec, start, temporary } from './helpers.ts';

test('Pi to isolated fake Ollama: preflight, exact tagged model and real tool loop', { timeout: 30000 }, async t => {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'run via deploy/stage.sh in its private network');
  const executable = process.env.RELAY_TEST_PI!;
  const model = 'llama3.1:latest';
  const id = `ollama/${model}`;
  const tag = { name: model, model, size: 1234 };
  const info = { capabilities: ['completion', 'tools'] };
  let tags: object[] = [tag];
  let details: object = info;
  let version = '0.33.3';
  const turns: { model: string; reasoning_effort?: string; max_tokens: number; tools: { function: { name: string } }[];
    messages: { role: string; content: unknown }[] }[] = [];
  const endpoint = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'GET' && req.url === '/api/version') return res.end(JSON.stringify({ version }));
    if (req.method === 'GET' && req.url === '/api/tags') return res.end(JSON.stringify({ models: tags }));
    if (req.method === 'POST' && req.url === '/api/show' && ['llama3.1:latest', 'qwen3.5:4b', 'qwen3.5:9b'].includes(JSON.parse(body).model)) {
      return res.end(JSON.stringify(details));
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const data = JSON.parse(body);
    turns.push(data);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'local', model: data.model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    send({ role: 'assistant' });
    if (data.messages.at(-1).role === 'user') {
      send({ tool_calls: [{ index: 0, type: 'function', id: 'read_1', function: { name: 'fixture_read', arguments: '{}' } }] });
      send({}, 'tool_calls');
    } else {
      send({ content: 'Summit' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  endpoint.listen(11434, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => { endpoint.close(); endpoint.closeAllConnections(); });
  const root = temporary(t);
  tags = [];
  await assert.rejects(prepareOllama(root, id), /installed/);
  tags = [{ ...tag, remote_host: 'example.invalid' }];
  await assert.rejects(prepareOllama(root, id), /installed/);
  tags = [tag];
  for (details of [{ ...info, remote_model: 'remote' }, { capabilities: ['completion'] },
    { capabilities: ['completion', 'tools', 'thinking'] }]) {
    await assert.rejects(prepareOllama(root, id), /tool support/);
  }
  assert.equal(existsSync(join(root, 'pi')), false);
  details = info;
  await prepareOllama(root, id);
  await assert.rejects(prepareOllama(root, id), { code: 'EEXIST' });
  const { launch, waitFor, events, get } = await start(t, { ...mock(root), models: [id], concurrency: 1,
    backend: { adapter: 'pi', executable } });
  assert.deepEqual((await get('/models')).json().models, [{ id, name: id }]);
  assert.equal(turns.length, 0);
  const agent = await launch('Use fixture_read. Which station follows River?');
  await waitFor(agent.id, 'succeeded', 15000);
  assert.equal(turns.length, 2);
  for (const turn of turns) {
    assert.equal(turn.model, model);
    assert.equal(turn.reasoning_effort, undefined);
    assert.ok(turn.max_tokens > 0 && turn.max_tokens <= 512);
    assert.deepEqual(turn.tools.map(tool => tool.function.name), ['fixture_read']);
  }
  assert.match(JSON.stringify(turns[1]?.messages.at(-1)), /Orchard/);
  const history = await events(agent.id);
  assert.ok(history.some(e => e.type === 'tool.finished' && e.payload.status === 'success'));
  assert.ok(history.some(e => e.type === 'message.completed' && e.payload.text === 'Summit'));

  const qwenRoot = temporary(t);
  const names = ['qwen3.5:4b', 'qwen3.5:9b'];
  const ids = names.map(name => `ollama/${name}`);
  const provision = () => prepareOllama(qwenRoot, ...ids);
  await assert.rejects(prepareOllama(qwenRoot, id, ids[0]!), /two distinct/);
  await assert.rejects(prepareOllama(qwenRoot, ids[0]!, ids[0]!), /two distinct/);
  version = '0.1.0';
  await assert.rejects(provision(), /versions/);
  version = '0.33.3';
  tags = names.map(name => ({ ...tag, model: name, name }));
  details = { capabilities: [...info.capabilities, 'thinking'], details: { family: 'other' } };
  await assert.rejects(provision(), /metadata/);
  assert.equal(existsSync(join(qwenRoot, 'pi')), false);
  details = { capabilities: [...info.capabilities, 'thinking'], details: { family: 'qwen35' } };
  const second = tags.pop()!;
  await assert.rejects(provision(), /installed/);
  assert.equal(existsSync(join(qwenRoot, 'pi')), false);
  tags.push(second);
  await provision();
  const qwen = await start(t, { ...mock(qwenRoot), models: ids, concurrency: 1, backend: { adapter: 'pi', executable } });
  assert.deepEqual((await qwen.get('/models')).json().models, ids.map(id => ({ id, name: id })));
  assert.equal((await qwen.post('', { ...spec, modelId: id })).statusCode, 403);
  for (const modelId of ids) {
    turns.length = 0;
    const run = await qwen.post('', { ...spec, modelId });
    assert.equal(run.statusCode, 202);
    await qwen.waitFor(run.json().id, 'succeeded', 10000);
    assert.equal(turns.length, 2);
    for (const turn of turns) {
      assert.equal(`ollama/${turn.model}`, modelId);
      assert.equal(turn.reasoning_effort, 'none');
      assert.deepEqual(turn.tools.map(tool => tool.function.name), ['fixture_read']);
    }
  }
});
