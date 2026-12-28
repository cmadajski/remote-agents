import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { Store } from '../src/store.ts';
import { mock, spec, start, temporary } from './helpers.ts';

const schema = JSON.parse(readFileSync(new URL('../../shared/protocol/dashboard.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020().addSchema(schema, 'dashboard');
const validHistory = ajv.getSchema('dashboard#/$defs/history')!;
const validHost = ajv.getSchema('dashboard#/$defs/host')!;
type Get = Awaited<ReturnType<typeof start>>['get'];

async function history(get: Get, query = '') {
  const response = await get('/history' + query);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const page = response.json<ReturnType<Store['history']>>();
  assert.ok(validHistory(page), JSON.stringify(validHistory.errors));
  return page;
}

async function host(get: Get) {
  const response = await get('/host');
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const value = response.json();
  assert.ok(validHost(value), JSON.stringify(validHost.errors));
  assert.equal(new Date(value.sampledAt).toISOString(), value.sampledAt);
  return value;
}

// Seed the journal directly. No listener, workspace, worker or model is needed.
function seed(store: Store, prompt: string, existing?: string, projectId = spec.projectId) {
  return store.enqueue(randomUUID(), 'synthetic', { ...spec, prompt, projectId }, existing);
}

test('auth and strict queries precede any dashboard sampling; missing readings stay null', async t => {
  const unavailable = async () => { throw new Error('private diagnostic'); };
  const open = t.mock.method(fs, 'open', unavailable);
  const statfs = t.mock.method(fs, 'statfs', unavailable);
  const { app, get } = await start(t);
  const capabilities = (await get('/health')).json().capabilities;
  assert.ok(capabilities.includes('history') && capabilities.includes('host_metrics'));
  for (const path of ['/history', '/host', '/host?extra=1']) {
    for (const authorization of ['', 'Bearer wrong']) {
      const response = await app.inject({ url: '/api/v1' + path, headers: { authorization } });
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().code, 'unauthorized');
    }
  }
  assert.deepEqual(await history(get), { runs: [], nextBefore: null });
  for (const query of ['limit=0', 'limit=51', 'limit=01', 'limit=1.0', 'limit=1&limit=2', 'offset=0', 'q=x',
    'before=', 'before=0', 'before=-1', 'before=01', 'before=1e2', 'before=9223372036854775808',
    'before=12345678901234567890', 'before=1&before=1', 'state=queued', 'state=Succeeded', 'state=running',
    'state=failed&state=succeeded', 'projectId=../a', 'projectId=', 'projectId=ABC', 'projectId=a%27',
    'projectId=' + 'x'.repeat(49)]) {
    const response = await get('/history?' + query);
    assert.equal(response.statusCode, 400, query);
    assert.equal(response.json().code, 'invalid');
  }
  assert.equal((await get('/host?disk=1')).statusCode, 400);
  assert.equal(open.mock.callCount() + statfs.mock.callCount(), 0);
  const { sampledAt, ...snapshot } = await host(get);
  assert.deepEqual(snapshot, { adapter: 'mock', piVersion: null, capacity: 2, active: 0, queued: 0,
    cpuPercent: null, memory: null, disk: null });
});

test('each terminal run keeps its own first user title, keys and times, without private event data', async t => {
  const root = temporary(t);
  const store = new Store(root);
  const initial = seed(store, '  Read\t  stations\r\nprivate body');
  const long = '🌊'.repeat(80);
  let failed, cancelled, interrupted;
  try {
    store.progress(initial.id, 'starting');
    store.record(initial.id, { type: 'message.completed', payload: { role: 'assistant', text: 'private answer' } });
    store.settle(initial.id, { state: 'succeeded' });
    failed = seed(store, long + 'private suffix', initial.id);
    store.progress(initial.id, 'starting');
    store.record(initial.id, { type: 'message.completed', payload: { role: 'user', text: 'private other message' } });
    store.settle(initial.id, { state: 'failed', message: 'private failure' });
    cancelled = seed(store, 'Try\x00\u202e\ud800 again\u2028private line', initial.id);
    store.settle(initial.id, { state: 'cancelled' });
    interrupted = seed(store, '\u202e\x01', undefined, 'review-demo');
  } finally { store.close(); }
  const { get, events } = await start(t, mock(root)); // restart reconciles the last run
  const prior = await events(initial.id);
  const page = await history(get);
  assert.equal(page.nextBefore, null);
  assert.deepEqual(page.runs.map(({ id, agentId, projectId, title, state }) => [id, agentId, projectId, title, state]), [
    [interrupted.runId, interrupted.id, 'review-demo', 'Untitled run', 'interrupted'],
    [cancelled.runId, initial.id, 'scratch', 'Try again', 'cancelled'],
    [failed.runId, initial.id, 'scratch', long, 'failed'],
    [initial.runId, initial.id, 'scratch', 'Read stations', 'succeeded'],
  ]);
  assert.deepEqual(page.runs.map(r => r.startedAt === null), [true, true, false, false]);
  assert.doesNotMatch(JSON.stringify(page), /private|prompt|failure|payload|cursor|latestSeq/);
  for (const run of page.runs) {
    assert.equal(run.modelId, spec.modelId);
    for (const time of [run.createdAt, run.startedAt, run.endedAt]) {
      if (time !== null) assert.equal(new Date(time).toISOString(), time);
    }
    assert.deepEqual((await history(get, '?state=' + run.state)).runs, [run]);
  }
  const filtered = await history(get, '?projectId=scratch&state=failed&limit=1');
  assert.deepEqual(filtered, { runs: [page.runs[2]], nextBefore: null });
  assert.deepEqual((await history(get, '?projectId=review-demo&state=failed')).runs, []);
  assert.deepEqual((await history(get, '?projectId=other')).runs, []);
  assert.deepEqual(await events(initial.id), prior);
});

test('short single-line history titles match agent titles', async t => {
  const root = temporary(t);
  const store = new Store(root);
  const titles: string[] = [];
  try {
    for (const prompt of ['Read stations', '🌊🌊🌊🌊', 'go']) {
      const agent = seed(store, prompt);
      titles.unshift(agent.title);
      store.settle(agent.id, { state: 'succeeded' });
    }
  } finally { store.close(); }
  const { get } = await start(t, mock(root));
  assert.deepEqual((await history(get)).runs.map(r => r.title), titles);
});

test('exclusive rowid pages survive tied timestamps, large integers and a newer insertion', async t => {
  const root = temporary(t);
  const store = new Store(root);
  const order: string[] = [];
  try {
    for (let i = 0; i < 51; i++) {
      const agent = seed(store, `Example ${i}`);
      store.settle(agent.id, { state: 'cancelled' });
      order.unshift(agent.runId);
    }
  } finally { store.close(); }
  const db = new DatabaseSync(join(root, 'relay.sqlite'));
  const time = '2026-12-26T00:00:00.000Z';
  const offset = 9007199254740992n;
  try { db.prepare('UPDATE runs SET rowid=rowid+?, createdAt=?, endedAt=?').run(offset, time, time); }
  finally { db.close(); }
  const first = await start(t, mock(root));
  const page = await history(first.get);
  assert.equal(page.runs.length, 25);
  assert.equal(page.nextBefore, String(offset + 27n));
  assert.equal((await history(first.get, '?limit=50')).runs.length, 50);
  await first.app.close();
  const writer = new Store(root);
  try { writer.settle(seed(writer, 'New').id, { state: 'cancelled' }); }
  finally { writer.close(); }
  const { get } = await start(t, mock(root));
  const next = await history(get, '?before=' + page.nextBefore);
  assert.equal(next.nextBefore, String(offset + 2n));
  const end = await history(get, '?limit=1&before=' + next.nextBefore);
  assert.equal(end.nextBefore, null);
  assert.deepEqual([...page.runs, ...next.runs, ...end.runs].map(run => run.id), order);
  assert.deepEqual(await history(get, '?before=1'), { runs: [], nextBefore: null });
  assert.deepEqual(await history(get, '?before=9223372036854775807'), await history(get));
});

test('worker counts distinguish the queue, starting, running and pending cancellation from history', t => {
  const store = new Store(temporary(t));
  try {
    const one = seed(store, 'One'), two = seed(store, 'Two');
    seed(store, 'Three');
    store.progress(one.id, 'starting');
    store.progress(two.id, 'starting');
    store.progress(two.id, 'running');
    assert.deepEqual({ ...store.workerCounts() }, { active: 2, queued: 1 });
    store.progress(two.id, 'cancel_requested');
    assert.deepEqual(store.history(25), { runs: [], nextBefore: null });
    assert.deepEqual({ ...store.workerCounts() }, { active: 2, queued: 1 });
    store.settle(two.id, { state: 'cancelled' });
    assert.deepEqual({ ...store.workerCounts() }, { active: 1, queued: 1 });
    assert.equal(store.history(25).runs[0]?.id, two.runId);
  } finally { store.close(); }
});

test('Pi adapter, aggregate CPU deltas, MemAvailable and unprivileged disk space; independent failures',
  { skip: process.platform !== 'linux' }, async t => {
    const config = mock(temporary(t));
    const { get } = await start(t, { ...config, concurrency: 1, backend: { adapter: 'pi', executable: 'not-invoked' } });
    const low = 'cpu  100 2 30 500 4 5 6 9 50 1\ncpu0 10 20 30 40\n';
    const high = 'cpu  110 3 35 560 19 7 9 13 57 2\ncpu0 10 20 30 50\n';
    const ticks = [low, high];
    let ram = 'MemTotal:   100 kB\nMemFree: 1 kB\nMemAvailable: 25 kB\n';
    const open = t.mock.method(fs, 'open', async (path: string) => {
      const text = path === '/proc/meminfo' ? ram : ticks.shift();
      if (!text) throw new Error('private read failure');
      return { read: async (buffer: Buffer) => ({ buffer, bytesRead: buffer.write(text) }), close: async () => {} };
    });
    let blocks = 100n;
    const disk = t.mock.method(fs, 'statfs', async () => {
      if (!blocks) throw new Error('private statfs failure');
      return { bsize: 4096n, blocks, bfree: 30n, bavail: 5n };
    });
    const { sampledAt, ...snapshot } = await host(get);
    assert.deepEqual(snapshot, { adapter: 'pi', piVersion: '1.9.0', capacity: 1, active: 0, queued: 0, cpuPercent: 25,
      memory: { totalBytes: 102400, availableBytes: 25600 }, disk: { totalBytes: 409600, availableBytes: 20480 } });
    assert.deepEqual(open.mock.calls.map(c => c.arguments), [['/proc/stat', 'r'], ['/proc/meminfo', 'r'], ['/proc/stat', 'r']]);
    assert.deepEqual(disk.mock.calls[0]!.arguments, [config.root, { bigint: true }]);
    ram = 'MemTotal: 100 kB\nMemFree: 25 kB\n';
    ticks.push(high, low); // regressing counters
    const partial = await host(get);
    assert.equal(partial.memory, null);
    assert.equal(partial.cpuPercent, null);
    assert.deepEqual(partial.disk, snapshot.disk);
    blocks = 0n;
    ram = 'MemTotal: 100 kB\nMemAvailable: 0 kB\n';
    ticks.push(low, low); // no elapsed ticks, not a measurement of zero load
    const stalled = await host(get);
    assert.equal(stalled.disk, null);
    assert.equal(stalled.cpuPercent, null);
    assert.equal(stalled.memory.availableBytes, 0);
    blocks = 2n ** 54n;
    ram = 'MemTotal: 100 kB\nMemAvailable: 101 kB\n';
    ticks.push(low, high);
    const invalid = await host(get);
    assert.equal(invalid.memory, null);
    assert.equal(invalid.disk, null);
    assert.equal(invalid.cpuPercent, 25);
  });

test('authenticated host with platform primitives exposes only the documented aggregate shape', async t => {
  const { get } = await start(t);
  const value = await host(get);
  assert.equal(value.adapter, 'mock');
  assert.equal(value.piVersion, null);
  for (const space of [value.disk, value.memory]) {
    if (space) assert.ok(space.availableBytes <= space.totalBytes);
  }
});
