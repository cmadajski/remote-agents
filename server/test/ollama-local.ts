// Staging only: the isolated network namespace contains no host Ollama or other network interface.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareOllama } from '../../deploy/ollama.mts';
import { mock, start, temporary } from './helpers.ts';

test('Pi to isolated fake Ollama: preflight, exact tagged model and real tool loop', { timeout: 30000 }, async t => {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'run via deploy/stage.sh in its private network');
  const executable = process.env.RELAY_TEST_PI!;
  const model = 'llama3.1:latest';
  const id = `ollama/${model}`;
  const tag = { name: model, model, size: 1234 };
  const info = { capabilities: ['completion', 'tools'] };
  let tags: object[] = [tag];
  let details: object = info;
  const turns: { model: string; max_tokens: number; tools: { function: { name: string } }[];
    messages: { role: string; content: unknown }[] }[] = [];
  const endpoint = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'GET' && req.url === '/api/tags') return res.end(JSON.stringify({ models: tags }));
    if (req.method === 'POST' && req.url === '/api/show' && body === JSON.stringify({ model })) {
      return res.end(JSON.stringify(details));
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const data = JSON.parse(body);
    turns.push(data);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'local', model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    send({ role: 'assistant' });
    if (turns.length === 1) {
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
    assert.ok(turn.max_tokens > 0 && turn.max_tokens <= 512);
    assert.deepEqual(turn.tools.map(tool => tool.function.name), ['fixture_read']);
  }
  assert.match(JSON.stringify(turns[1]?.messages.at(-1)), /Orchard/);
  const history = await events(agent.id);
  assert.ok(history.some(e => e.type === 'tool.finished' && e.payload.status === 'success'));
  assert.ok(history.some(e => e.type === 'message.completed' && e.payload.text === 'Summit'));
});
