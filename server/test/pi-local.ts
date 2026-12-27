// Optional integration: the installed CLI, not a live model. The only provider is an
// OpenAI-compatible fixture bound to a random loopback port with a dummy credential.
import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { checkPiVersion, privateDir } from '../src/config.ts';
import { mock, start, temporary } from './helpers.ts';

test('isolated Pi CLI: only fixture_read, two sessions, tool, replay, follow-up and abort', { timeout: 45000 }, async t => {
  const executable = process.env.RELAY_TEST_PI ?? '';
  assert.ok(isAbsolute(executable), 'Set RELAY_TEST_PI to the absolute path of Pi 1.9.0');
  const root = temporary(t);
  checkPiVersion(executable, root);
  const requests: { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }[] = [];
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push(data);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'local', model: 'stations', object: 'chat.completion.chunk', created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    send({ role: 'assistant' });
    const last = data.messages.at(-1);
    if (JSON.stringify(last).includes('WAIT_FOR_STOP')) return;
    if (last.role === 'tool') {
      send({ content: 'The station is ' });
      send({ content: 'Summit.' });
      send({}, 'stop');
    } else {
      send({ tool_calls: [{ index: 0, id: `call${requests.length}`, type: 'function',
        function: { name: 'fixture_read', arguments: '{}' } }] });
      send({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => { provider.close(); provider.closeAllConnections(); });
  const { port } = provider.address() as AddressInfo;
  writeFileSync(join(privateDir(join(root, 'pi')), 'models.json'), JSON.stringify({ providers: {
    'relay-fixture': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'dummy',
      models: [{ id: 'stations' }] },
  } }));
  const { launch, events, waitFor, post } = await start(t, {
    ...mock(root), backend: { adapter: 'pi', executable }, models: ['relay-fixture/stations'],
  });
  const [a, b] = await Promise.all([launch('station A'), launch('station B')]);
  await Promise.all([waitFor(a.id, 'succeeded', 15000), waitFor(b.id, 'succeeded', 15000)]);
  const first = await events(a.id);
  assert.ok(first.some(e => e.type === 'tool.finished' && e.payload.status === 'success'));
  assert.ok(first.some(e => e.type === 'message.completed' && e.payload.text === 'The station is Summit.'));
  assert.equal((await post(`/${a.id}/messages`, { prompt: 'second task' })).statusCode, 202);
  await waitFor(a.id, 'succeeded', 15000);
  assert.equal(requests.length, 6);
  for (const req of requests) assert.deepEqual(req.tools.map(tool => tool.function.name), ['fixture_read']);
  const followUp = JSON.stringify(requests.at(-1)?.messages);
  assert.match(followUp, /station A/);
  assert.doesNotMatch(followUp, /station B/);
  assert.match(followUp, /Orchard/);
  renameSync(join(root, 'sessions', a.id), join(root, 'saved'));
  await post(`/${a.id}/messages`, { prompt: 'must not reach provider without history' });
  await waitFor(a.id, 'failed', 10000);
  assert.equal(requests.length, 6);
  const c = await launch('WAIT_FOR_STOP');
  await waitFor(c.id, 'running', 10000);
  assert.equal((await post(`/${c.id}/cancel`)).statusCode, 200);
  await waitFor(c.id, 'cancelled');
});
