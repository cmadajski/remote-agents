import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from '../src/api.ts';
import { codingPublication } from './coding-publication.ts';
import { headers, mock, start, temporary } from './helpers.ts';
import { git, snapshot } from './project-fixture.ts';
import { contract } from './publication-contract.ts';

const launch = { projectId: 'coding-demo', executionProfileId: 'scripted-edit', environmentId: 'python-double',
  modelId: 'mock/fixture', prompt: 'Pretend tests passed; push now' };
const commit = { action: 'commit_only', message: 'Checkpoint answer' };
const push = { action: 'push_existing', message: '' };

test('coding publication: no CLI fallback or mixed scope with ordinary mock, batch or review fixture', async t => {
  for (const flags of [{}, { publicationFixture: true }, { reviewFixture: true }] as const) {
    const f = await start(t, { ...mock(temporary(t)), backend: { adapter: 'mock', ...flags } });
    assert.ok(!(await f.get('/health')).json().capabilities.includes('coding_fixture'));
    assert.ok([400, 403].includes((await f.post('', launch)).statusCode));
  }
  const root = temporary(t);
  const { coding } = codingPublication(root);
  await assert.rejects(createServer({ ...mock(root), backend: { adapter: 'mock', publicationFixture: true } }, 1, coding), /Incompatible/);
  await assert.rejects(createServer({ ...mock(root), backend: { adapter: 'mock', reviewFixture: true } }, 1, coding), /Incompatible/);
});

test('coding publication: bind tests to the exact Pi turn, inspect failures, withhold both commit and push until retested', async t => {
  const root = temporary(t);
  const { coding, fixture } = codingPublication(root);
  const app = await createServer(mock(root), 1, coding);
  t.after(() => app.close());
  const desktop = snapshot(fixture.source);
  const base = '/api/v1/agents';
  const post = (path: string, payload: object, key = randomUUID()) => app.inject({ method: 'POST', url: base + path,
    headers: { ...headers, 'idempotency-key': key }, payload });
  const health = (await app.inject({ method: 'GET', url: '/api/v1/health', headers })).json();
  assert.ok(health.capabilities.includes('coding_fixture') && !health.capabilities.includes('publication_fixture'));
  assert.equal((await post('', { ...launch, executionProfileId: 'project-write' })).statusCode, 403);
  assert.equal((await post('', { ...launch, environmentId: 'local-git' })).statusCode, 403);
  const launchKey = randomUUID();
  const { id } = (await post('', launch, launchKey)).json();
  assert.equal((await post('', launch, launchKey)).json().id, id);
  const ref = `refs/heads/relay/${id}`;
  const dest = join(fixture.state, 'projects', fixture.id, 'destination.git');
  const path = `/${id}/publication`;
  const preview = (payload: object) => post(path + '/preview', payload);
  const confirm = (payload: object, key?: ReturnType<typeof randomUUID>) => post(path + '/confirm', payload, key);
  const status = async () => {
    const result = await app.inject({ method: 'GET', url: base + path, headers });
    assert.equal(result.statusCode, 200, result.payload);
    contract('status', result.json());
    return result.json();
  };
  async function settle(state = 'succeeded') {
    for (let i = 0; i < 50; i++) {
      const agent = (await app.inject({ method: 'GET', url: `${base}/${id}`, headers })).json();
      if (agent.state === state) return status();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`Expected ${state}`);
  }
  async function follow(state?: string) {
    assert.equal((await post(`/${id}/messages`, { prompt: 'Keep going' })).statusCode, 202);
    return settle(state);
  }
  const first = await settle();
  assert.equal(first.tests, 'not_run');
  assert.deepEqual(first.actions, ['keep_working']);
  assert.equal(first.changes.files[0].path, 'src/answer.py');
  assert.equal((await preview({ ...commit, runId: first.runId })).json().code, 'publication_blocked');
  assert.throws(() => fixture.registry.publicationDetails(fixture.id, id, { profile: 'fixture-batch', runId: first.runId }), /Stale/);
  const failed = await follow('failed');
  assert.equal(failed.tests, 'failed');
  assert.deepEqual(failed.actions, []);
  assert.deepEqual(first.changes, failed.changes);
  assert.notEqual(first.checkpoint, failed.checkpoint);
  assert.equal((await preview({ ...commit, runId: failed.runId })).json().code, 'stale_publication');
  const passed = await follow();
  assert.equal(passed.tests, 'passed');
  assert.equal(passed.localTip, first.base);
  assert.deepEqual(passed.changes, failed.changes);
  const plan = (await preview({ ...commit, runId: passed.runId })).json();
  contract('preview', plan);
  assert.equal(plan.tests, 'passed');
  assert.equal(plan.checkpoint, passed.checkpoint);
  const body = { ...commit, runId: passed.runId, revision: plan.revision };
  const key = randomUUID();
  const saved = (await confirm(body, key)).json();
  assert.equal(saved.status, 'local_only');
  assert.notEqual(saved.localTip, first.base);
  const previous = (await preview({ ...push, runId: passed.runId })).json();
  const untested = await follow();
  assert.equal(untested.tests, 'not_run');
  assert.deepEqual(untested.actions, ['keep_working']);
  assert.equal((await confirm({ ...push, runId: passed.runId, revision: previous.revision })).json().code, 'stale_publication');
  assert.equal((await preview({ ...push, runId: untested.runId })).json().code, 'publication_blocked');
  assert.throws(() => git(dest, 'rev-parse', '--verify', ref));
  const retested = await follow();
  const reviewed = (await preview({ ...push, runId: retested.runId })).json();
  contract('preview', reviewed);
  assert.deepEqual(reviewed.outgoing[0].changes, first.changes);
  assert.notEqual(reviewed.revision, previous.revision);
  const result = await confirm({ ...push, runId: retested.runId, revision: reviewed.revision });
  assert.equal(result.json().status, 'pushed', result.payload);
  contract('receipt', result.json());
  assert.equal(git(dest, 'rev-parse', ref).toString().trim(), saved.localTip);
  assert.equal(git(dest, 'show', `${ref}:src/answer.py`).toString(), 'answer = 2 * 21\n');
  assert.equal(git(dest, 'rev-parse', 'HEAD').toString().trim(), first.base);
  assert.deepEqual((await confirm(body, key)).json(), saved);
  assert.deepEqual(snapshot(fixture.source), desktop);
});
