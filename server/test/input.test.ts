import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { createServer } from '../src/api.ts';
import { workerEnv } from '../src/config.ts';
import type { Agent, RelayEvent } from '../src/domain.ts';
import type { ScriptedInput } from '../src/input-fixture.ts';
import { jsonLines } from '../src/jsonl.ts';
import { Store } from '../src/store.ts';
import { headers, mock, spec, start, temporary } from './helpers.ts';
import { ask, demo, type Host } from './input.ts';
import { fixtureStreams } from './fixture-streams.ts';

const valid = new Ajv2020().compile(JSON.parse(readFileSync(
  new URL('../../shared/protocol/event.schema.json', import.meta.url), 'utf8',
)));
const rpc = { type: 'extension_ui_response', id: 'd7464d59-8475-437f-80b6-d9a0d7e1cf91' };

async function fixture(t: TestContext, scenario = 'normal', root = temporary(t), timeoutMs?: number) {
  const replies: { id: string; frame: object }[] = [];
  const children = new Map<string, ReturnType<ScriptedInput['start']>>();
  const script: ScriptedInput = {
    timeoutMs,
    start({ id }) {
      const file = fileURLToPath(new URL('./input-peer.mjs', import.meta.url));
      const child = spawn(process.execPath, [file, id, scenario], {
        cwd: root, env: workerEnv(root), detached: true, stdio: 'pipe',
      });
      children.set(id, child);
      child.stderr.on('data', jsonLines(frame => replies.push({ id, frame })));
      return child;
    },
  };
  return { ...await start(t, mock(root), 10, script), replies, script, children };
}

async function resolved(host: Host, { id, runId }: Agent, resolution: string) {
  const events = (await host.events(id)).filter(e => e.runId === runId);
  for (const e of events) assert.ok(valid(e), JSON.stringify(valid.errors));
  const [asked, answered] = events.filter(e => e.type.startsWith('input.'));
  assert.equal(events.filter(e => e.type.startsWith('input.')).length, 2);
  assert.ok(asked?.type === 'input.requested');
  const { action, requestId } = asked.payload;
  assert.equal(action, 'preview_station');
  assert.notEqual(requestId, rpc.id);
  assert.equal(answered?.type, 'input.resolved');
  assert.deepEqual(answered.payload, { requestId, resolution });
  assert.equal(events.filter(e => e.type === 'run.settled').length, 1);
  assert.equal(events.at(-1)?.type, 'run.settled');
  assert.ok(answered.seq < events.at(-1)!.seq);
  assert.doesNotMatch(JSON.stringify(events), /not public|d7464d59|Relay fixture|extension_ui|confirmed/);
}

test('confirmation is an injected mock fixture only; scratch, Pi and other fixtures cannot opt in', async t => {
  const plain = await start(t);
  assert.ok(!(await plain.get('/health')).json().capabilities.includes('input_fixture'));
  assert.equal((await plain.post('', demo)).statusCode, 403);
  assert.equal((await plain.post(`/${randomUUID()}/inputs/${randomUUID()}`, {})).statusCode, 404);
  const host = await fixture(t);
  assert.ok((await host.get('/health')).json().capabilities.includes('input_fixture'));
  assert.deepEqual((await host.get('/projects')).json().projects.map((p: { id: string }) => p.id), ['scratch', 'input-demo']);
  const cfg = mock(temporary(t));
  for (const backend of [{ adapter: 'pi', executable: '/no' }, { adapter: 'mock', reviewFixture: true },
    { adapter: 'mock', publicationFixture: true }] as const) {
    await assert.rejects(createServer({ ...cfg, backend }, 1, host.script), /Incompatible/);
  }
  await assert.rejects(createServer(cfg, 1, { ...host.script, timeoutMs: 30_001 }), /deadline/);
  for (const change of [{ projectId: 'scratch' }, { modelId: 'relay-fixture/stations' }, { executionProfileId: 'scratch' }]) {
    assert.equal((await host.post('', { ...demo, ...change })).statusCode, 403);
  }
  const scratch = await host.launch('/input');
  await host.waitFor(scratch.id, 'failed');
  assert.ok(!(await host.events(scratch.id)).some(e => e.type.startsWith('input.')));
  assert.deepEqual(host.replies, []);
});

test('strict authenticated pending scope; concurrent agents and retries cannot cross or double-answer', async t => {
  const host = await fixture(t);
  const [a, b] = await Promise.all([ask(host), ask(host)]);
  assert.notEqual(a.event.payload.requestId, b.event.payload.requestId);
  const url = '/api/v1/agents' + a.path;
  assert.equal((await host.app.inject({ url, method: 'POST' })).statusCode, 401);
  assert.equal((await host.app.inject({ url, method: 'POST', headers, payload: a.body })).statusCode, 400);
  for (const body of [{}, { decision: 'approve' }, { ...a.body, confirmed: true }, { ...a.body, decision: true },
    { ...a.body, runId: 'x' }, { ...a.body, decision: 'yes' }, { ...a.body, message: 'not public' }]) {
    assert.equal((await host.post(a.path, body)).statusCode, 400);
  }
  assert.equal((await host.post(a.path + '?answer=true', a.body)).statusCode, 400);
  for (const [path, body] of [[a.path, b.body], [b.path, a.body], [a.path.replace(a.agent.id, b.agent.id), b.body],
    [a.path.replace(a.event.payload.requestId, rpc.id), a.body]] as const) {
    assert.equal((await host.post(path, body)).json().code, 'stale_input');
  }
  assert.equal((await host.post(`/${a.agent.id}/messages`, { prompt: 'skip' })).statusCode, 409);
  assert.deepEqual(host.replies, []);
  const key = randomUUID();
  const deny = { ...a.body, decision: 'deny' };
  const both = await Promise.all([host.post(a.path, deny, key), host.post(a.path, deny, key)]);
  assert.deepEqual(both.map(r => r.statusCode), [204, 204]);
  await host.waitFor(a.agent.id, 'succeeded');
  assert.equal((await host.post(a.path, a.body, key)).json().code, 'key_conflict');
  assert.equal((await host.post(b.path, b.body, key)).json().code, 'key_conflict');
  assert.equal((await host.post('', spec, key)).json().code, 'key_conflict');
  assert.equal((await host.post(a.path, deny)).json().code, 'stale_input');
  await host.waitFor(b.agent.id, 'running');
  const competing = await Promise.all([host.post(b.path, b.body), host.post(b.path, b.body)]);
  assert.deepEqual(competing.map(r => r.statusCode).sort(), [204, 409]);
  await host.waitFor(b.agent.id, 'succeeded');
  await resolved(host, a.agent, 'deny');
  await resolved(host, b.agent, 'approve');
  assert.deepEqual(host.replies, [
    { id: a.agent.id, frame: { ...rpc, confirmed: false } }, { id: b.agent.id, frame: { ...rpc, confirmed: true } },
  ]);
  const next = await ask(host, a.agent);
  assert.equal((await host.post(a.path, deny, key)).statusCode, 204);
  assert.equal((await host.post(next.path, a.body)).json().code, 'stale_input');
  assert.equal((await host.post(a.path, next.body)).json().code, 'stale_input');
  assert.equal(host.replies.length, 2);
});

test('reconnect sees the same pending request, resolves on the ordered live stream, never on disconnect', { timeout: 8000 }, async t => {
  const host = await fixture(t);
  const { agent, event, path, body } = await ask(host);
  const url = `/api/v1/events?agentId=${agent.id}&after=${event.seq - 1}`;
  const first = Promise.withResolvers<RelayEvent>();
  const offline = await host.app.injectWS(url, { headers }, {
    onInit(ws) { ws.once('message', data => first.resolve(JSON.parse(data.toString()))); },
  });
  assert.deepEqual(await first.promise, event);
  // Fastify's injected duplex streams need both ends retired explicitly.
  offline.terminate();
  for (const client of host.app.websocketServer.clients) client.terminate();
  const frames: RelayEvent[] = [];
  const socket = await host.app.injectWS(url, { headers }, {
    onInit(ws) { ws.on('message', data => {
      const value = JSON.parse(data.toString());
      frames.push(value);
      if (value.type === 'run.settled') ws.close();
    }); },
  });
  const closed = once(socket, 'close');
  assert.deepEqual(await host.events(agent.id, event.seq - 1), [event]);
  assert.equal((await host.post(path, body)).statusCode, 204);
  await closed;
  for (const client of host.app.websocketServer.clients) client.terminate();
  assert.deepEqual(frames, await host.events(agent.id, event.seq - 1));
  assert.deepEqual(frames[0], event);
  assert.equal(frames[1]?.type, 'input.resolved');
  assert.deepEqual(frames.map(e => e.seq), frames.map((_, i) => event.seq + i));
});

test('JVM stream bridge authenticates upgrades and isolates a late close from the replacement', { timeout: 8000 }, async t => {
  const host = await fixture(t);
  const { agent, event, path, body } = await ask(host);
  const url = `/api/v1/events?agentId=${agent.id}&after=${event.seq - 1}`;
  const streams = fixtureStreams(host.app);
  try {
    assert.equal(await streams.open(1, url, 'Bearer invalid'), 401);
    assert.equal(streams.drain(1), undefined);
    assert.equal(await streams.open(2, url, headers.authorization), 101);
    assert.equal(await streams.open(3, url, headers.authorization), 101);
    await assert.rejects(streams.open(2, url, headers.authorization), /Invalid stream/);
    streams.close(2);
    streams.close(2);
    assert.equal(streams.drain(2), undefined);
    assert.equal((await host.post(path, body)).statusCode, 204);
    await host.waitFor(agent.id, 'succeeded');
    const expected = await host.events(agent.id, event.seq - 1);
    const frames: RelayEvent[] = [];
    while (frames.length < expected.length) {
      const batch = streams.drain(3);
      assert.ok(batch);
      frames.push(...batch.map(text => JSON.parse(text)));
      if (!batch.length) await pause(5, undefined, { signal: t.signal });
    }
    assert.deepEqual(frames, expected);
    assert.deepEqual(streams.drain(3), []);
  } finally { streams.shutdown(); }
  assert.equal(streams.drain(3), undefined);
  while (host.app.websocketServer.clients.size) await pause(5, undefined, { signal: t.signal });
});

test('JVM stream bridge closes both ends on overflow instead of delivering a partial tail', { timeout: 8000 }, async t => {
  const host = await fixture(t);
  const { agent, event } = await ask(host);
  const streams = fixtureStreams(host.app, 1);
  try {
    const url = `/api/v1/events?agentId=${agent.id}&after=`;
    assert.equal(await streams.open(1, url + '0', headers.authorization), 101);
    while (host.app.websocketServer.clients.size) await pause(5, undefined, { signal: t.signal });
    assert.equal(streams.drain(1), undefined);
    assert.equal(await streams.open(2, url + (event.seq - 1), headers.authorization), 101);
    let frames = streams.drain(2);
    while (frames?.length === 0) {
      await pause(5, undefined, { signal: t.signal });
      frames = streams.drain(2);
    }
    assert.deepEqual(frames?.map(text => JSON.parse(text)), [event]);
    assert.deepEqual(host.replies, []);
  } finally { streams.shutdown(); }
});

test('deadline cancels the dialog without approval, even if a late answer beats the timer callback', async t => {
  const host = await fixture(t, 'normal', temporary(t), 50);
  const a = (await host.post('', demo)).json<Agent>();
  await host.waitFor(a.id, 'failed');
  await resolved(host, a, 'expired');
  assert.deepEqual(host.replies, [{ id: a.id, frame: { ...rpc, cancelled: true } }]);
  const slow = await fixture(t);
  const { agent, event, path, body } = await ask(slow);
  const clock = t.mock.method(Date, 'now', () => Date.parse(event.payload.expiresAt));
  try { assert.equal((await slow.post(path, body)).json().code, 'stale_input'); }
  finally { clock.mock.restore(); }
  await slow.waitFor(agent.id, 'failed');
  await resolved(slow, agent, 'expired');
  assert.deepEqual(slow.replies, [{ id: agent.id, frame: { ...rpc, cancelled: true } }]);
});

test('stop and shutdown invalidate pending input before settlement; stale decisions cannot restart a worker', async t => {
  const root = temporary(t);
  const host = await fixture(t, 'normal', root);
  const lost = await ask(host);
  host.children.get(lost.agent.id)!.kill();
  await host.waitFor(lost.agent.id, 'interrupted');
  assert.equal((await host.post(lost.path, lost.body)).json().code, 'stale_input');
  await resolved(host, lost.agent, 'interrupted');
  const a = await ask(host);
  const b = await ask(host);
  await host.post(`/${a.agent.id}/cancel`);
  assert.equal((await host.post(a.path, a.body)).json().code, 'stale_input');
  await host.waitFor(a.agent.id, 'cancelled');
  await host.app.close();
  const fresh = await fixture(t, 'normal', root);
  await resolved(fresh, a.agent, 'cancelled');
  await resolved(fresh, b.agent, 'interrupted');
  assert.equal((await fresh.post(b.path, b.body)).json().code, 'stale_input');
  assert.deepEqual([...host.replies, ...fresh.replies], []);
});

test('lost HTTP reply and Pi exit after dispatch: retry across restart only reads the durable decision', async t => {
  const root = temporary(t);
  const host = await fixture(t, 'lost', root);
  const { agent, path, body } = await ask(host);
  const key = randomUUID();
  await host.post(path, body, key); // caller never sees the result
  await host.waitFor(agent.id, 'interrupted');
  assert.deepEqual(host.replies, [{ id: agent.id, frame: { ...rpc, confirmed: true } }]);
  const before = await host.events(agent.id);
  await host.app.close();
  const fresh = await fixture(t, 'normal', root);
  assert.equal((await fresh.post(path, body, key)).statusCode, 204);
  assert.equal((await fresh.post(path, body)).json().code, 'stale_input');
  assert.deepEqual(await fresh.events(agent.id), before);
  await resolved(fresh, agent, 'approve');
  await fresh.waitFor(agent.id, 'interrupted');
  assert.deepEqual(fresh.replies, []);
});

test('ambiguous error after recording a decision revokes the responder without sending or retrying it', async t => {
  const host = await fixture(t);
  const { agent, path, body } = await ask(host);
  const key = randomUUID();
  const save = Store.prototype.answerInput;
  t.mock.method(Store.prototype, 'answerInput', function (this: Store, ...args: Parameters<typeof save>) {
    save.apply(this, args);
    throw new Error('not public'); // committed, but dispatch did not start
  });
  const problem = await host.post(path, body, key);
  assert.equal(problem.statusCode, 503);
  assert.equal(problem.json().code, 'unconfirmed');
  assert.doesNotMatch(problem.payload, /not public/);
  assert.equal((await host.post(path, body, key)).statusCode, 204);
  assert.equal((await host.post(path, body)).json().code, 'stale_input');
  await host.waitFor(agent.id, 'failed');
  await resolved(host, agent, 'approve');
  assert.deepEqual(host.replies, []);
});

test('cold reconciliation closes a journaled orphan once without resuming it', async t => {
  const root = temporary(t);
  const store = new Store(root);
  const agent = store.enqueue(randomUUID(), 'test', demo);
  const requestId = randomUUID();
  store.progress(agent.id, 'starting');
  store.progress(agent.id, 'running');
  store.record(agent.id, { type: 'input.requested', payload: {
    requestId, action: 'preview_station', expiresAt: new Date(Date.now() + 30_000).toISOString(),
  } });
  store.close(); // no shutdown or settlement
  const host = await fixture(t, 'normal', root);
  await host.waitFor(agent.id, 'interrupted');
  assert.equal((await host.post(`/${agent.id}/inputs/${requestId}`, { runId: agent.runId, decision: 'approve' })).statusCode, 409);
  await resolved(host, agent, 'interrupted');
  assert.deepEqual(host.replies, []);
});

test('non-allowlisted and out-of-order RPC never expose arbitrary prompts, accept input or settle successfully', async t => {
  for (const scenario of ['early', 'outside', 'args', 'id', 'method', 'notification', 'title', 'message', 'field', 'error',
    'overlap', 'premature']) {
    const host = await fixture(t, scenario);
    const agent = (await host.post('', demo)).json<Agent>();
    await host.waitFor(agent.id, 'failed');
    if (['overlap', 'premature'].includes(scenario)) await resolved(host, agent, 'interrupted');
    else {
      const events = await host.events(agent.id);
      assert.ok(!events.some(e => e.type.startsWith('input.')), scenario);
      assert.doesNotMatch(JSON.stringify(events), /not public|d7464d59/);
    }
    assert.deepEqual(host.replies, [], scenario);
    await host.app.close();
  }
  const again = await fixture(t, 'again');
  const { agent, path, body } = await ask(again);
  await again.post(path, body);
  await again.waitFor(agent.id, 'failed');
  await resolved(again, agent, 'approve');
  assert.equal(again.replies.length, 1);
});
