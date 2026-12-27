import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import type { Agent, RelayEvent } from '../src/domain.ts';
import { headers, mock, spec, start, temporary } from './helpers.ts';

const validEvent = new Ajv2020().compile(JSON.parse(readFileSync(
  new URL('../../shared/protocol/event.schema.json', import.meta.url), 'utf8',
)));

test('authenticated HTTP and WS, capabilities and safe error responses', async t => {
  const { app, get, post } = await start(t);
  for (const authorization of ['', 'Bearer wrong']) {
    const res = await app.inject({ url: '/api/v1/health', headers: { authorization } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, 'unauthorized');
    await assert.rejects(app.injectWS('/api/v1/events?agentId=bad', { headers: { authorization } }), /401/);
  }
  assert.equal((await get('/health')).json().adapter, 'mock');
  assert.deepEqual((await get('/projects')).json().projects[0].executionProfileIds, ['scratch']);
  assert.equal((await get('/models')).json().models[0].id, spec.modelId);
  assert.equal((await post('', spec, 'not-a-uuid')).statusCode, 400);
  for (const invalid of [{ projectId: '../not-allowed' }, { modelId: '--exec' }, { executionProfileId: 'write' }]) {
    assert.equal((await post('', { ...spec, ...invalid })).statusCode, 403);
  }
  for (const invalid of [{ path: '/tmp' }, { prompt: ' ' }, { prompt: 1 }, { prompt: 'a'.repeat(8001) }]) {
    assert.equal((await post('', { ...spec, ...invalid })).statusCode, 400);
  }
  assert.equal((await post('', { prompt: 's'.repeat(65536) })).statusCode, 413);
  const bad = await app.inject({ url: '/api/v1/agents', method: 'POST', payload: '{bad',
    headers: { ...headers, 'content-type': 'application/json' } });
  assert.equal(bad.statusCode, 400);
  assert.equal((await get('/agents?limit=200')).statusCode, 400);
  assert.equal((await get('/agents/missing')).statusCode, 404);
  assert.deepEqual((await get('/agents')).json().agents, []);
});

test('UUID idempotency, bounded concurrency, queue cancellation, follow-up isolation', async t => {
  const { app, get, post, waitFor, events, launch } = await start(t);
  const key = randomUUID();
  const launchSpec = { ...spec, prompt: '/wait' };
  const [one, two] = await Promise.all([post('', launchSpec, key), post('', { prompt: '/wait',
    modelId: spec.modelId, executionProfileId: 'scratch', projectId: 'scratch' }, key)]);
  assert.equal(one.statusCode, 202);
  const a = one.json<Agent>();
  assert.equal(a.id, two.json().id);
  assert.equal((await post('', spec, key)).statusCode, 409);
  const b = await launch('/wait');
  const c = await launch();
  const d = await launch('/wait');
  await Promise.all([waitFor(a.id, 'running'), waitFor(b.id, 'running')]);
  await waitFor(c.id, 'queued');
  assert.equal((await post(`/${d.id}/cancel`)).json().state, 'cancelled');
  assert.equal((await post(`/${a.id}/messages`, { prompt: 'now?' })).statusCode, 409);
  await Promise.all([post(`/${a.id}/cancel`), post(`/${a.id}/cancel`)]);
  await waitFor(a.id, 'cancelled');
  await waitFor(c.id, 'succeeded');
  assert.equal((await post(`/${a.id}/cancel`)).json().state, 'cancelled');
  const secondKey = randomUUID();
  const follow = await post(`/${a.id}/messages`, { prompt: 'again' }, secondKey);
  assert.notEqual(follow.json().runId, a.runId);
  assert.equal(follow.json().id, a.id);
  const stale = await app.inject({ method: 'POST', url: `/api/v1/agents/${a.id}/cancel`,
    headers: { ...headers, 'x-relay-run-id': a.runId } });
  assert.equal(stale.statusCode, 409);
  await waitFor(a.id, 'succeeded');
  const retry = await post(`/${a.id}/messages`, { prompt: 'again' }, secondKey);
  assert.equal(retry.json().runId, follow.json().runId);
  assert.equal((await events(a.id)).filter(e => e.type === 'run.settled').length, 2);
  assert.equal((await events(b.id)).some(e => e.type === 'run.settled'), false);
  assert.equal((await get('/agents?offset=1&limit=2')).json().agents.length, 2);
  assert.equal((await get('/agents')).json().agents.length, 4);
  await post(`/${b.id}/cancel`);
  await waitFor(b.id, 'cancelled');
});

test('live WS, offline completion, ordered replay from last cursor without gaps or raw data', { timeout: 8000 }, async t => {
  const { app, launch, get, waitFor, events } = await start(t, mock(temporary(t)), 60);
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  assert.ok(url.startsWith('http://127.0.0.1:'));
  const agent = await launch('Test 🌊\u2028\u2029');
  const stream = (after: number) => new WebSocket(`${url.replace('http:', 'ws:')}/api/v1/events?agentId=${agent.id}&after=${after}`, { headers });
  const received: RelayEvent[] = [];
  const live = stream(0);
  live.on('message', raw => {
    const event = JSON.parse(raw.toString());
    received.push(event);
    if (event.type === 'tool.started') live.close();
  });
  await once(live, 'close');
  const after = received.at(-1)!.seq;
  const done = await waitFor(agent.id, 'succeeded');
  const reconnected = stream(after);
  reconnected.on('message', raw => {
    const event = JSON.parse(raw.toString());
    received.push(event);
    if (event.type === 'run.settled') reconnected.close();
  });
  await once(reconnected, 'close');
  assert.deepEqual(received.map(e => e.seq), Array.from({ length: done.latestSeq }, (_, i) => i + 1));
  assert.deepEqual(received, await events(agent.id));
  for (const e of received) assert.ok(validEvent(e), JSON.stringify(validEvent.errors));
  assert.deepEqual(received.slice(after), await events(agent.id, after));
  assert.ok(received.some(e => e.type === 'message.delta'));
  assert.doesNotMatch(JSON.stringify(received), /not public|diagnostic|thinking|secret/);
  assert.equal((await get(`/agents/${agent.id}/events?after=-1`)).statusCode, 400);
  assert.equal((await get(`/agents/${agent.id}/events?after=99999`)).json().code, 'reset');
  await assert.rejects(app.injectWS(`/api/v1/events?agentId=${agent.id}&after=99999`, { headers }), /409/);
});

test('mock Pi command correlation, late acknowledgement, malformed output, provider failures, process loss', async t => {
  const { launch, waitFor, events } = await start(t);
  for (const [prompt, state] of [
    ['/wrong-id', 'failed'], ['/handled', 'failed'], ['/error', 'failed'], ['/invalid', 'failed'],
    ['/exit', 'interrupted'], ['/input', 'failed'], ['/fast', 'succeeded'],
  ] as const) {
    const { id } = await launch(prompt);
    await waitFor(id, state);
    const all = await events(id);
    for (const e of all) assert.ok(validEvent(e), JSON.stringify(validEvent.errors));
    assert.equal(all.filter(e => e.type === 'run.settled').length, 1);
    assert.deepEqual(all.at(-1)!.payload, { state });
  }
});
