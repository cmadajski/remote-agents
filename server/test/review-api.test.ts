import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { config, digest, type Config } from '../src/config.ts';
import type { Agent, ReviewRequest } from '../src/domain.ts';
import type { changes } from '../src/review-demo.ts';
import { headers, mock, spec, start, temporary, token } from './helpers.ts';

type Host = Awaited<ReturnType<typeof start>>;
type Page = ReturnType<typeof changes>;
const demo = { ...spec, projectId: 'review-demo', executionProfileId: 'demo-write', environmentId: 'python-demo' };
const schema = JSON.parse(readFileSync(new URL('../../shared/protocol/changes.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020().addSchema(schema, 'changes');
const validPage = ajv.getSchema('changes')!;
const validRequest = ajv.getSchema('changes#/$defs/request')!;
const validReceipt = ajv.getSchema('changes#/$defs/receipt')!;

function fixture(t: TestContext, root = temporary(t), delay = 10) {
  const cfg: Config = { ...mock(root), backend: { adapter: 'mock', reviewFixture: true } };
  return start(t, cfg, delay);
}
async function launch(host: Host, overrides = {}, key = randomUUID()) {
  const result = await host.post('', { ...demo, ...overrides }, key);
  assert.equal(result.statusCode, 202, result.payload);
  const { id } = result.json<Agent>();
  return host.waitFor(id, 'succeeded');
}
async function page(host: Host, id: string, query = '') {
  const result = await host.get(`/agents/${id}/changes${query}`);
  assert.equal(result.statusCode, 200, result.payload);
  assert.equal(result.headers['cache-control'], 'no-store');
  const value = result.json<Page>();
  assert.ok(validPage(value), JSON.stringify(validPage.errors));
  return value;
}
function approval({ runId, revision }: Page): ReviewRequest {
  const body = { runId, revision, decision: 'approve', commitMessage: 'Reviewed greetings\n\nTest blank names 🌊' } as const;
  assert.ok(validRequest(body));
  return body;
}

test('review demo is explicit, mock-only and isolated; normal hosts keep scratch only', async t => {
  const root = temporary(t);
  writeFileSync(join(root, 'token.sha256'), digest(token));
  const saved = process.env;
  try {
    process.env = { RELAY_STATE_DIR: root };
    assert.deepEqual(config().backend, { adapter: 'mock' });
    assert.equal(config(true).root, join(root, 'review-fixture'));
    assert.deepEqual(config(true).backend, { adapter: 'mock', reviewFixture: true });
    for (const mode of ['pi', 'pi-fixture', 'other']) {
      process.env.RELAY_ADAPTER = mode;
      assert.throws(() => config(true), /requires the mock adapter/);
    }
  } finally { process.env = saved; }
  const plain = await start(t);
  assert.ok(!(await plain.get('/health')).json().capabilities.includes('review_fixture'));
  assert.equal((await plain.get('/projects')).json().projects.length, 1);
  assert.equal((await plain.post('', demo)).statusCode, 400);
  assert.equal((await plain.post('', { ...spec, projectId: demo.projectId })).statusCode, 403);
  assert.equal((await plain.get('/agents/test/changes')).statusCode, 404);
  assert.equal((await plain.post('/test/review', {})).statusCode, 404);
  const host = await fixture(t);
  assert.ok((await host.get('/health')).json().capabilities.includes('review_fixture'));
  const catalog = (await host.get('/projects')).json().projects;
  assert.deepEqual(catalog.map((p: { id: string }) => p.id), ['scratch', demo.projectId]);
  assert.deepEqual(catalog[1].executionProfileIds, ['demo-read', 'demo-write']);
  assert.deepEqual(catalog[1].environments.map((e: { id: string }) => e.id), ['python-demo', 'assets-demo']);
  for (const payload of [{ ...spec, environmentId: demo.environmentId }, { ...demo, environmentId: undefined },
    { ...demo, environmentId: '/tmp' }, { ...demo, executionProfileId: 'project-write' },
    { ...demo, executionProfileId: 'scratch' }, { ...demo, modelId: 'ollama/demo' }]) {
    assert.equal((await host.post('', payload)).statusCode, 403);
  }
  const scratch = await host.launch();
  await host.waitFor(scratch.id, 'succeeded');
  assert.equal((await host.get(`/agents/${scratch.id}/changes`)).statusCode, 404);
  assert.equal((await host.post(`/${scratch.id}/review`, { runId: scratch.runId, revision: '0'.repeat(64),
    decision: 'reject', commitMessage: '' })).statusCode, 404);
});

test('authenticated, revision-bound pages; scoped launch/follow-up and no worker or diff events', async t => {
  const host = await fixture(t);
  const key = randomUUID();
  const agent = await launch(host, {}, key);
  const { id, runId } = agent;
  assert.equal((await host.post('', demo, key)).json().id, id);
  assert.equal((await host.post('', { ...demo, environmentId: 'assets-demo' }, key)).json().code, 'key_conflict');
  const route = `/agents/${id}/changes`;
  assert.equal((await host.app.inject({ url: `/api/v1${route}` })).statusCode, 401);
  assert.equal((await host.app.inject({ method: 'POST', url: `/api/v1/agents/${id}/review` })).statusCode, 401);
  const first = await page(host, id, '?offset=0');
  assert.equal(first.runId, runId);
  assert.equal(first.canApprove, true);
  assert.equal(first.synthetic, true);
  assert.equal(first.review, null);
  assert.equal(first.nextOffset, 3);
  const second = await page(host, id, `?offset=3&revision=${first.revision}`);
  assert.equal(second.nextOffset, null);
  const files = [...first.files, ...second.files];
  assert.equal(new Set(files.map(f => f.path)).size, first.totalFiles);
  assert.equal(files.reduce((sum, f) => sum + f.additions, 0), first.additions);
  for (const query of ['offset=3', 'offset=-1', 'path=.env', 'revision=bad', `offset=50&revision=${first.revision}`]) {
    assert.equal((await host.get(`${route}?${query}`)).statusCode, 400);
  }
  assert.equal((await host.get(`${route}?revision=${'0'.repeat(64)}`)).json().code, 'stale_review');
  const prompt = 'Please show changes';
  assert.equal((await host.post(`/${id}/messages`, { prompt, executionProfileId: 'scratch' })).statusCode, 400);
  const next = (await host.post(`/${id}/messages`, { prompt })).json<Agent>();
  assert.notEqual(next.runId, runId);
  assert.equal(next.executionProfileId, demo.executionProfileId);
  assert.equal(next.environmentId, demo.environmentId);
  await host.waitFor(id, 'succeeded');
  const refreshed = await page(host, id);
  assert.equal(refreshed.branch, first.branch);
  assert.notEqual(refreshed.revision, first.revision);
  assert.equal((await host.get(`${route}?offset=3&revision=${first.revision}`)).json().code, 'stale_review');
  assert.equal((await host.post(`/${id}/review`, approval(first))).json().code, 'stale_review');
  assert.equal(refreshed.review, null);
  const events = await host.events(id);
  assert.equal(events.filter(e => e.type === 'run.settled').length, 2);
  assert.doesNotMatch(JSON.stringify(events), /tool\.|greeting\.py|revision/);
  assert.ok(!existsSync(join(host.config.root, 'workspaces')));
});

test('one durable decision: concurrent retries, conflicts, reload and historical receipt after a later run', async t => {
  const root = temporary(t);
  const host = await fixture(t, root);
  const { id } = await launch(host);
  const { id: other } = await launch(host);
  const changes = await page(host, id);
  const original = await host.events(id);
  const body = approval(changes);
  const key = randomUUID(), path = `/${id}/review`;
  assert.equal((await host.post(`/${other}/review`, body)).json().code, 'stale_review');
  assert.equal((await host.post(path, { ...body, runId: randomUUID() })).json().code, 'stale_review');
  assert.equal((await host.post(path, { ...body, revision: 'a'.repeat(64) })).json().code, 'stale_review');
  const [one, two] = await Promise.all([host.post(path, body, key), host.post(path, {
    decision: body.decision, commitMessage: body.commitMessage, revision: body.revision, runId: body.runId,
  }, key)]);
  assert.equal(one.statusCode, 200, one.payload);
  assert.deepEqual(one.json(), two.json());
  const receipt = one.json();
  assert.ok(validReceipt(receipt), JSON.stringify(validReceipt.errors));
  assert.deepEqual(receipt, { ...body, agentId: id, recordedAt: receipt.recordedAt });
  for (const override of [{ decision: 'reject' }, { commitMessage: 'edited' }, { revision: 'b'.repeat(64) }]) {
    assert.equal((await host.post(path, { ...body, ...override }, key)).json().code, 'key_conflict');
  }
  assert.equal((await host.post('', demo, key)).json().code, 'key_conflict');
  assert.equal((await host.post(path, { ...body, decision: 'reject' })).json().code, 'already_reviewed');
  assert.deepEqual(await host.events(id), original);
  assert.equal((await page(host, other)).review, null);
  await host.app.close();
  const restarted = await fixture(t, root);
  assert.deepEqual(await page(restarted, id), { ...changes, review: receipt });
  assert.deepEqual((await restarted.post(path, body, key)).json(), receipt);
  await restarted.post(`/${id}/messages`, { prompt: 'New example' });
  await restarted.waitFor(id, 'succeeded');
  assert.equal((await restarted.post(path, body)).json().code, 'stale_review');
  assert.deepEqual((await restarted.post(path, body, key)).json(), receipt);
  const fresh = await page(restarted, id);
  assert.equal(fresh.review, null);
  const results = await Promise.all(['reject', 'approve'].map(decision =>
    restarted.post(path, { ...approval(fresh), decision })));
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
});

test('strict decision body and key; blocked and empty previews allow non-approval only', async t => {
  const host = await fixture(t);
  for (const [overrides, decision] of [[{ environmentId: 'assets-demo' }, 'request_changes'],
    [{ executionProfileId: 'demo-read' }, 'keep_working']] as const) {
    const { id } = await launch(host, overrides);
    const snapshot = await page(host, id);
    const body = approval(snapshot);
    const path = `/${id}/review`;
    assert.equal(snapshot.canApprove, false);
    assert.ok(snapshot.blockers.length > 0);
    assert.equal((await host.post(path, body)).json().code, 'approval_blocked');
    assert.equal((await host.post(path, body, 'invalid')).json().code, 'invalid_key');
    assert.equal((await host.app.inject({ method: 'POST', url: `/api/v1/agents${path}`, headers, payload: body })).statusCode, 400);
    for (const invalid of [{ path: '/tmp' }, { destination: 'main' }, { decision: 'commit' }, { decision: 'push' },
      { decision: 'merge' }, { revision: '../' }, { runId: null }, { commitMessage: undefined },
      { commitMessage: 'a'.repeat(1025) }, { commitMessage: '\n ' }, { commitMessage: 'a\x00b' },
      { commitMessage: 'a\u202eb' }, { commitMessage: '\ud800' }]) {
      assert.equal((await host.post(path, { ...body, ...invalid })).statusCode, 400);
    }
    assert.equal((await page(host, id)).review, null);
    const result = await host.post(path, { ...body, decision, commitMessage: '' });
    assert.equal(result.json().decision, decision);
    assert.deepEqual((await page(host, id)).review, result.json());
  }
});

test('cancelled, active or interrupted simulations cannot be reviewed or automatically replayed', async t => {
  const root = temporary(t);
  const host = await fixture(t, root, 30_000);
  const { id, runId } = (await host.post('', demo)).json<Agent>();
  assert.equal((await host.get(`/agents/${id}/changes`)).json().code, 'not_ready');
  assert.equal((await host.post(`/${id}/review`, { runId, revision: '0'.repeat(64),
    decision: 'approve', commitMessage: 'Hello' })).json().code, 'stale_review');
  await host.post(`/${id}/cancel`);
  await host.waitFor(id, 'cancelled');
  assert.equal((await host.get(`/agents/${id}/changes`)).json().code, 'not_ready');
  const interrupted = (await host.post('', demo)).json<Agent>();
  await host.app.close();
  const restarted = await fixture(t, root);
  await restarted.waitFor(interrupted.id, 'interrupted');
  assert.equal((await restarted.get(`/agents/${interrupted.id}/changes`)).json().code, 'not_ready');
  assert.equal((await restarted.post(`/${interrupted.id}/messages`, { prompt: 'again' })).json().code, 'not_ready');
});

test('v1 migration keeps the existing scratch run, launch fingerprint, cursor and follow-up binding', async t => {
  const root = temporary(t);
  const db = new DatabaseSync(join(root, 'relay.sqlite'));
  const id = randomUUID(), run = randomUUID(), key = randomUUID(), time = new Date().toISOString();
  try {
    db.exec(readFileSync(new URL('../src/001.sql', import.meta.url), 'utf8'));
    db.prepare('INSERT INTO agents VALUES(?,?,?,?,?,?,?,?)').run(id, 'scratch', spec.modelId, spec.prompt, run, 1, time, time);
    db.prepare("INSERT INTO runs VALUES(?,?,'succeeded',?,?,?,NULL)").run(run, id, time, time, time);
    db.prepare("INSERT INTO events VALUES(?,1,?,?,'run.settled',?)").run(id, run, time, '{"state":"succeeded"}');
    const request = digest(JSON.stringify([null, 'scratch', spec.modelId, 'scratch', spec.prompt])).toString('hex');
    db.prepare('INSERT INTO idempotency_keys VALUES(?,?,?)').run(key, request, id);
  } finally { db.close(); }
  const host = await start(t, mock(root));
  const retained = (await host.post('', spec, key)).json<Agent>();
  assert.equal(retained.id, id);
  assert.equal(retained.executionProfileId, 'scratch');
  assert.equal(retained.environmentId, null);
  assert.equal(retained.latestSeq, 1);
  assert.equal((await host.post(`/${id}/messages`, { prompt: 'again' })).statusCode, 202);
  await host.waitFor(id, 'succeeded');
  assert.equal((await host.events(id, 1))[0]?.seq, 2);
});
