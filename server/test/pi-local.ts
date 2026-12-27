// Optional integration: real CLI, scripted loopback model. No live provider or owner config.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdirSync, renameSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { checkPiVersion, type Config } from '../src/config.ts';
import type { RelayEvent } from '../src/domain.ts';
import { fixtureModel, startFixture } from '../src/pi-fixture.ts';
import { headers, mock, start, temporary } from './helpers.ts';

test('Pi CLI: concurrent tool calls, WS replay, restart, session isolation and stop', { timeout: 60000 }, async t => {
  const executable = process.env.RELAY_TEST_PI ?? '';
  assert.ok(isAbsolute(executable), 'Set RELAY_TEST_PI to the absolute path of Pi 1.9.0');
  const root = temporary(t);
  checkPiVersion(executable, root);
  const requests: { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }[] = [];
  const settings: Config = {
    ...mock(root), models: [fixtureModel],
    backend: { adapter: 'pi', executable, fixture: path => startFixture(path, data => requests.push(data)) },
  };
  const first = await start(t, settings);
  const url = await first.app.listen({ host: '127.0.0.1', port: 0 });
  assert.equal((await first.get('/health')).json().adapter, 'pi');
  assert.match((await first.get('/models')).json().models[0].name, /scripted test only/);
  const [a, b] = await Promise.all([first.launch('station A'), first.launch('station B')]);
  const received: RelayEvent[] = [];
  function watch(after: number, until: RelayEvent['type']) {
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}/api/v1/events?agentId=${a.id}&after=${after}`, { headers });
    ws.on('message', raw => {
      const event = JSON.parse(raw.toString());
      received.push(event);
      if (event.type === until) ws.close();
    });
    return once(ws, 'close');
  }
  await watch(0, 'message.delta');
  assert.ok(received.some(e => e.type === 'tool.finished' && e.payload.status === 'success'));
  const [done] = await Promise.all([first.waitFor(a.id, 'succeeded', 15000), first.waitFor(b.id, 'succeeded', 15000)]);
  await watch(received.at(-1)!.seq, 'run.settled');
  assert.deepEqual(received, await first.events(a.id));
  assert.equal(received.length, done.latestSeq);
  assert.ok(received.some(e => e.type === 'message.completed' && e.payload.text.includes('turn 1. Orchard → River → Summit.')));
  const c = await first.launch('/wait');
  await first.waitFor(c.id, 'running', 10000);
  await first.app.close();
  assert.ok(!readdirSync(root).some(name => name.startsWith('fixture-config-')));

  const { launch, events, waitFor, post } = await start(t, settings);
  await waitFor(c.id, 'interrupted');
  assert.deepEqual(await events(a.id), received);
  assert.equal((await post(`/${a.id}/messages`, { prompt: 'second task' })).statusCode, 202);
  await waitFor(a.id, 'succeeded', 15000);
  assert.ok((await events(a.id, done.latestSeq)).some(e => e.type === 'message.completed' && e.payload.text.includes('turn 2.')));
  for (const req of requests) assert.deepEqual(req.tools.map(tool => tool.function.name), ['fixture_read']);
  const followUp = JSON.stringify(requests.at(-1)?.messages);
  assert.match(followUp, /station A/);
  assert.doesNotMatch(followUp, /station B/);
  assert.match(followUp, /Orchard/);
  const before = requests.length;
  renameSync(join(root, 'sessions', a.id), join(root, 'saved'));
  await post(`/${a.id}/messages`, { prompt: 'must not reach provider without history' });
  await waitFor(a.id, 'failed', 10000);
  assert.equal(requests.length, before);

  const [d, e] = await Promise.all([launch('/wait A'), launch('/wait B')]);
  const until = Date.now() + 10000;
  for (const id of [d.id, e.id]) {
    while (!(await events(id)).some(event => event.type === 'message.delta')) {
      assert.ok(Date.now() < until, 'Both workers should stream before stop');
      await pause(50);
    }
  }
  assert.equal((await post(`/${d.id}/cancel`)).statusCode, 200);
  await waitFor(d.id, 'cancelled');
  await waitFor(e.id, 'running');
  await post(`/${e.id}/cancel`);
  await waitFor(e.id, 'cancelled');
});
