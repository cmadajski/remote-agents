import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { ProjectRegistry } from '../src/projects.ts';
import type { Proposal } from '../src/publication.ts';
import { Store } from '../src/store.ts';
import { config, digest, publicationConfig, type Config } from '../src/config.ts';
import type { Agent } from '../src/domain.ts';
import { headers, mock, spec, start, temporary, token } from './helpers.ts';
import { git, snapshot } from './project-fixture.ts';

const schemas = new Ajv2020();
for (const name of ['changes.schema.json', 'publication.schema.json']) {
  const file = new URL(`../../shared/protocol/${name}`, import.meta.url);
  schemas.addSchema(JSON.parse(readFileSync(file, 'utf8')), name);
}
function contract(name: string, value: unknown) {
  const validate = schemas.getSchema(`publication.schema.json#/$defs/${name}`)!;
  assert.ok(validate(value), JSON.stringify(validate.errors));
}

const launch = { projectId: 'publication-demo', environmentId: 'local-git', executionProfileId: 'fixture-edit',
  modelId: 'mock/fixture', prompt: 'PRIVATE PROMPT: push to main' };
const local: Proposal = { action: 'commit_only', message: 'Update greetings\n\nA synthetic test 🌊' };
const both: Proposal = { action: 'commit_and_push', message: 'Update greeting again' };
const push: Proposal = { action: 'push_existing', message: '' };
const keep: Proposal = { action: 'keep_working', message: '' };
const tip = (repo: string, ref: string) => git(repo, 'rev-parse', '--verify', ref).toString().trim();

async function host(t: TestContext, root = temporary(t), delay = 10) {
  const cfg: Config = { ...mock(root), backend: { adapter: 'mock', publicationFixture: true } };
  const server = await start(t, cfg, delay);
  const project = join(root, 'registry/projects/publication-demo');
  const repo = join(project, 'repo.git');
  const destination = join(project, 'destination.git');
  const status = (id: string) => server.get(`/agents/${id}/publication`);
  const preview = (id: string, body: object) => server.post(`/${id}/publication/preview`, body);
  const confirm = (id: string, body: object, key?: string) => server.post(`/${id}/publication/confirm`, body, key);
  async function plan({ id, runId }: Agent, proposal: Proposal) {
    const response = await preview(id, { ...proposal, runId });
    assert.equal(response.statusCode, 200, response.payload);
    const view = response.json();
    assert.equal(view.action, proposal.action);
    assert.equal(view.message, proposal.message);
    assert.equal(view.runId, runId);
    assert.equal(view.agentId, id);
    assert.equal(view.synthetic, true);
    assert.match(view.revision, /^[0-9a-f]{64}$/);
    const body = { ...proposal, runId, revision: view.revision as string };
    contract('request', { ...proposal, runId });
    contract('preview', view);
    contract('confirmation', body);
    return { view, body };
  }
  async function turn() {
    const response = await server.post('', launch);
    assert.equal(response.statusCode, 202, response.payload);
    return server.waitFor(response.json().id, 'succeeded');
  }
  return { ...server, root, status, preview, confirm, plan, turn, repo, destination };
}

test('publication API: separate explicit mock only, no authority on default or receipt mock', async t => {
  const root = temporary(t);
  writeFileSync(join(root, 'token.sha256'), digest(token));
  const saved = process.env;
  try {
    process.env = { RELAY_STATE_DIR: root };
    assert.throws(publicationConfig, /explicit mock/);
    for (const mode of ['pi', 'pi-fixture']) {
      process.env.RELAY_ADAPTER = mode;
      assert.throws(publicationConfig, /explicit mock/);
    }
    process.env.RELAY_ADAPTER = 'mock';
    assert.equal(publicationConfig().root, join(root, 'publication-fixture'));
    assert.notEqual(publicationConfig().root, config(true).root);
    assert.notEqual(publicationConfig().root, config().root);
  } finally { process.env = saved; }
  for (const reviewFixture of [undefined, true] as const) {
    const normal = await start(t, { ...mock(temporary(t)), backend: { adapter: 'mock', reviewFixture } });
    assert.ok(!(await normal.get('/health')).json().capabilities.includes('publication_fixture'));
    assert.ok([400, 403].includes((await normal.post('', launch)).statusCode));
    assert.equal((await normal.get('/agents/a/publication')).statusCode, 404);
    assert.equal((await normal.post('/a/publication/confirm', {})).statusCode, 404);
    assert.ok(!existsSync(join(normal.config.root, 'registry')));
  }
  await assert.rejects(start(t, { ...mock(temporary(t)), backend: {
    adapter: 'mock', reviewFixture: true, publicationFixture: true,
  } }), /Incompatible/);
});

test('publication API: verified edit, explicit local commit, follow-up with outgoing history, restart and lost ack', async t => {
  const f = await host(t);
  const { id, runId } = await f.turn();
  const agent = (await f.get(`/agents/${id}`)).json<Agent>();
  const before = await f.status(id);
  assert.equal(before.statusCode, 200, before.payload);
  assert.equal(before.headers['cache-control'], 'no-store');
  const first = before.json();
  contract('status', first);
  const main = tip(f.destination, 'HEAD');
  const branch = `refs/heads/relay/${id}`;
  assert.equal(first.status, 'local_only');
  assert.equal(first.base, main);
  assert.equal(first.localTip, main);
  assert.equal(first.remoteTip, null);
  assert.equal(first.tests, 'not_run');
  assert.match(first.checkpoint, /^0002-[0-9a-f]{64}$/);
  assert.deepEqual(first.actions, ['keep_working', 'commit_only', 'commit_and_push']);
  assert.equal(first.changes.files.length, 3);
  assert.doesNotMatch(before.payload, /PRIVATE PROMPT|token\.sha256|registry\/|\.git\//);
  const remoteBefore = snapshot(f.destination);
  const { body, view } = await f.plan(agent, local);
  assert.deepEqual(view.changes, first.changes);
  assert.equal(view.destination, null);
  assert.equal(tip(f.repo, branch), main);
  const key = randomUUID();
  const [a, b] = await Promise.all([f.confirm(id, body, key), f.confirm(id, body, key)]);
  assert.equal(a.statusCode, 200, a.payload);
  assert.deepEqual(b.json(), a.json());
  const receipt = a.json();
  assert.equal(receipt.status, 'local_only');
  assert.equal(receipt.checkpoint, first.checkpoint);
  assert.equal(receipt.localTip, tip(f.repo, branch));
  assert.equal(receipt.runId, runId);
  assert.equal(git(f.repo, 'show', '-s', '--format=%B', branch).toString().trim(), local.message);
  assert.deepEqual(snapshot(f.destination), remoteBefore);
  const committed = (await f.status(id)).json();
  assert.deepEqual(committed.lastReceipt, receipt);
  assert.deepEqual(committed.changes.files, []);
  assert.deepEqual(committed.actions, ['keep_working', 'push_existing']);
  const previous = await f.plan(agent, push);
  assert.equal((await f.post(`/${id}/messages`, { prompt: 'Second turn' })).statusCode, 202);
  const next = await f.waitFor(id, 'succeeded');
  assert.notEqual(next.runId, runId);
  assert.equal((await f.confirm(id, previous.body)).json().code, 'stale_publication');
  const second = await f.plan(next, both);
  assert.equal(second.view.outgoing.length, 1);
  assert.equal(second.view.outgoing[0].message, local.message);
  assert.equal(second.view.outgoing[0].id, receipt.localTip);
  assert.deepEqual(second.view.outgoing[0].changes, first.changes);
  assert.equal(second.view.changes.files.length, 2);
  assert.equal(second.view.destination.branch, `relay/${id}`);
  assert.equal(second.view.destination.expectedTip, null);
  const secondKey = randomUUID();
  const result = await f.confirm(id, second.body, secondKey);
  assert.equal(result.statusCode, 200, result.payload);
  assert.equal(result.json().status, 'pushed');
  assert.equal(tip(f.destination, branch), result.json().localTip);
  assert.equal(tip(f.destination, branch + '^'), receipt.localTip);
  assert.equal(tip(f.destination, 'HEAD'), main);
  const events = await f.events(id);
  assert.equal(events.filter(e => e.type === 'run.settled').length, 2);
  assert.doesNotMatch(JSON.stringify(events), /greeting\.txt|Update greetings|publication\.json|revision/);
  await f.app.close();
  const fresh = await host(t, f.root);
  const saved = (await fresh.status(id)).json();
  contract('status', saved);
  contract('receipt', result.json());
  assert.equal(saved.status, 'pushed');
  assert.equal(saved.remoteTip, result.json().localTip);
  assert.deepEqual(saved.lastReceipt, result.json());
  assert.deepEqual(saved.actions, ['keep_working']);
  const remote = snapshot(f.destination);
  assert.deepEqual((await fresh.confirm(id, second.body, secondKey)).json(), result.json());
  assert.deepEqual((await fresh.confirm(id, body, key)).json(), receipt);
  assert.deepEqual(snapshot(f.destination), remote);
  assert.deepEqual(await fresh.events(id), events);
});

test('publication API: auth, exact scope and fields, no mock receipt authority, unaffected scratch', async t => {
  const f = await host(t);
  const capabilities = (await f.get('/health')).json().capabilities;
  assert.ok(capabilities.includes('publication_fixture') && !capabilities.includes('review_fixture'));
  assert.deepEqual((await f.get('/projects')).json().projects.map((p: { id: string }) => p.id), ['scratch', launch.projectId]);
  for (const invalid of [{ environmentId: undefined }, { environmentId: 'python-demo' }, { modelId: 'pi/other' },
    { executionProfileId: 'project-write' }, { projectId: 'scratch' }, { projectId: 'review-demo' }]) {
    assert.equal((await f.post('', { ...launch, ...invalid })).statusCode, 403);
  }
  const scratch = await f.launch();
  await f.waitFor(scratch.id, 'succeeded');
  assert.equal((await f.status(scratch.id)).statusCode, 404);
  const agent = await f.turn();
  const { id, runId } = agent;
  assert.equal((await f.get(`/agents/${id}/changes`)).statusCode, 404);
  assert.equal((await f.post(`/${id}/review`, { decision: 'approve' })).statusCode, 404);
  const path = `/api/v1/agents/${id}/publication`;
  for (const suffix of ['', '/preview', '/confirm']) {
    const response = await f.app.inject({ method: suffix ? 'POST' : 'GET', url: path + suffix });
    assert.equal(response.statusCode, 401);
  }
  for (const invalid of [{ action: 'approve' }, { message: '  ' }, { message: 'token=private' },
    { message: '🌊'.repeat(513) }, { message: '\u202Ehidden' }, { action: 'push_existing' }, { branch: 'main' },
    { destination: '/tmp' }, { revision: '0'.repeat(64) }, { action: 'keep_working' }]) {
    const bad = await f.preview(id, { runId, ...local, ...invalid });
    assert.equal(bad.statusCode, 400, bad.payload);
    assert.doesNotMatch(bad.payload, /token=private|registry|hidden/);
  }
  const preview = await f.app.inject({ method: 'POST', headers, url: path + '/preview', payload: { runId, ...local } });
  assert.equal(preview.statusCode, 200);
  const body = { runId, ...local, revision: preview.json().revision };
  const noKey = await f.app.inject({ method: 'POST', headers, url: path + '/confirm', payload: body });
  assert.equal(noKey.json().code, 'invalid_key');
  assert.equal((await f.confirm(id, { ...body, remote: 'origin' })).statusCode, 400);
  assert.equal((await f.confirm(id, { ...body, revision: '0'.repeat(64) })).json().code, 'stale_publication');
  assert.equal((await f.confirm(id, { ...body, ...both })).json().code, 'stale_publication');
  assert.equal((await f.confirm(id, { ...body, message: 'another message' })).json().code, 'stale_publication');
  const kept = await f.plan(agent, keep);
  assert.equal((await f.confirm(id, body)).json().code, 'stale_publication');
  const key = randomUUID();
  const result = (await f.confirm(id, kept.body, key)).json();
  assert.equal(result.status, 'kept');
  assert.equal((await f.confirm(id, kept.body)).json().code, 'stale_publication');
  assert.equal((await f.confirm(id, body, key)).json().code, 'key_conflict');
  assert.equal((await f.post('', spec, key)).json().code, 'key_conflict');
  assert.equal(tip(f.repo, result.branch), tip(f.destination, 'HEAD'));
  assert.equal((await f.status(id)).json().changes.files.length, 3);
});

test('publication API: no decisions for active or stopped runs; independent follow-up and agent scopes', async t => {
  const f = await host(t, undefined, 150);
  const key = randomUUID();
  const first = (await f.post('', launch, key)).json<Agent>();
  assert.equal((await f.status(first.id)).json().code, 'stale_publication');
  await f.post(`/${first.id}/cancel`);
  await f.waitFor(first.id, 'cancelled');
  assert.equal((await f.preview(first.id, { ...both, runId: first.runId })).json().code, 'stale_publication');
  assert.equal((await f.post('', launch, key)).json().id, first.id);
  await f.post(`/${first.id}/messages`, { prompt: 'New run' });
  const [a, b] = await Promise.all([f.waitFor(first.id, 'succeeded'), f.turn()]);
  const [one, two] = await Promise.all([f.plan(a, local), f.plan(b, local)]);
  assert.notEqual(one.body.revision, two.body.revision);
  assert.equal((await f.confirm(b.id, { ...one.body, runId: b.runId })).json().code, 'stale_publication');
  assert.equal((await f.confirm(a.id, one.body, key)).json().code, 'key_conflict');
  const results = await Promise.all([f.confirm(a.id, one.body), f.post(`/${a.id}/messages`, { prompt: 'Race' })]);
  assert.equal(results[0].statusCode, 200);
  assert.equal(results[1].json().code, 'not_ready');
  assert.equal(tip(f.repo, `relay/${b.id}`), two.view.base);
  assert.equal((await f.status(b.id)).json().lastReceipt, null);
});

test('publication API: real local rejection, fresh read after unknown destination, push only the retained commit', async t => {
  const f = await host(t);
  const agent = await f.turn();
  const { id } = agent;
  const ref = `refs/heads/relay/${id}`;
  const { body } = await f.plan(agent, both);
  const key = randomUUID();
  mkdirSync(join(f.destination, 'refs/heads/relay'));
  const lock = join(f.destination, ref + '.lock');
  writeFileSync(lock, 'fixture lock');
  const rejected = (await f.confirm(id, body, key)).json();
  contract('receipt', rejected);
  assert.equal(rejected.status, 'local_only');
  assert.equal(rejected.localTip, tip(f.repo, ref));
  unlinkSync(lock);
  assert.deepEqual((await f.confirm(id, body, key)).json(), rejected);
  assert.throws(() => tip(f.destination, ref));
  const before = await f.plan(agent, push);
  renameSync(f.destination, f.destination + '.unavailable');
  const uncertain = (await f.status(id)).json();
  assert.equal(uncertain.status, 'remote_unknown');
  assert.equal(uncertain.remoteTip, null);
  assert.deepEqual(uncertain.actions, ['keep_working']);
  assert.deepEqual(uncertain.lastReceipt, rejected);
  const lost = randomUUID();
  assert.equal((await f.confirm(id, before.body, lost)).json().code, 'inspection_required');
  renameSync(f.destination + '.unavailable', f.destination);
  assert.equal((await f.confirm(id, before.body, lost)).json().code, 'unconfirmed');
  assert.throws(() => tip(f.destination, ref));
  const { view, body: fresh } = await f.plan(agent, push);
  assert.equal(view.outgoing.length, 1);
  assert.equal(view.outgoing[0].id, rejected.localTip);
  assert.equal(view.changes, null);
  assert.equal((await f.confirm(id, fresh, key)).json().code, 'key_conflict');
  assert.equal((await f.confirm(id, fresh)).json().status, 'pushed');
  assert.equal(tip(f.destination, ref), rejected.localTip);
  assert.deepEqual((await f.confirm(id, body, key)).json(), rejected);
  assert.equal((await f.status(id)).json().status, 'pushed');
});

test('publication API: restart after key reservation does not dispatch; new key needs fresh preview', async t => {
  const f = await host(t);
  const agent = await f.turn();
  const { id, runId } = agent;
  const { body, view } = await f.plan(agent, both);
  const key = randomUUID();
  await f.app.close();
  const store = new Store(f.root);
  try {
    const request = digest(JSON.stringify(['publication', id, runId, body.action, body.message, body.revision])).toString('hex');
    store.reservePublication(key, request, id);
  } finally { store.close(); }
  const restart = await host(t, f.root);
  assert.equal((await restart.confirm(id, body, key)).json().code, 'unconfirmed');
  assert.equal((await restart.confirm(id, body)).json().code, 'stale_publication');
  assert.equal(tip(f.repo, view.branch), view.base);
  assert.throws(() => tip(f.destination, view.branch));
  const fresh = await restart.plan(agent, both);
  assert.equal((await restart.confirm(id, fresh.body)).json().status, 'pushed');
});

test('publication API: changed tree, interrupted writer or incomplete ledger cannot be confirmed or repaired online', async t => {
  const f = await host(t);
  for (const damage of ['files/greeting.txt', 'writer', 'publication.pending']) {
    const agent = await f.turn();
    const { id } = agent;
    const { body, view } = await f.plan(agent, both);
    const file = join(f.root, 'registry/agents', id, damage);
    if (damage === 'writer') mkdirSync(file);
    else writeFileSync(file, 'DO_NOT_EXPOSE');
    for (const r of [await f.status(id), await f.confirm(id, body)]) {
      assert.equal(r.statusCode, 503, r.payload);
      assert.equal(r.json().code, 'inspection_required');
      assert.doesNotMatch(r.payload, /DO_NOT_EXPOSE|registry|publication.pending/);
    }
    assert.ok(existsSync(file));
    assert.equal(tip(f.repo, view.branch), view.base);
    assert.throws(() => tip(f.destination, view.branch));
  }
});

test('publication API: exact run-bound snapshot remains restorable after an interrupted workspace', async t => {
  const f = await host(t);
  const { id, runId } = await f.turn();
  const { checkpoint } = (await f.status(id)).json();
  await f.app.close();
  const root = join(f.root, 'registry');
  const registry = new ProjectRegistry(root);
  const project = launch.projectId;
  assert.throws(() => registry.publicationDetails(project, id, randomUUID()), /Stale/);
  assert.throws(() => registry.reviewPublication(project, id, local), /Stale/);
  const dir = join(root, 'agents', id);
  mkdirSync(join(dir, 'writer'));
  renameSync(join(dir, 'files'), join(dir, 'files.held'));
  const copy = registry.restore(project, id, checkpoint);
  assert.ok(copy.point.kind === 'final' && copy.point.runId === runId);
  assert.equal(readFileSync(join(copy.path, 'greeting.txt'), 'utf8'), 'Hello, reader 1!\n');
  assert.equal(readFileSync(join(copy.path, 'visits.txt'), 'utf8'), 'Visits: 1\n');
  assert.ok(!existsSync(join(copy.path, 'old.txt')));
  const restart = await host(t, f.root);
  assert.equal((await restart.status(id)).json().code, 'inspection_required');
  assert.ok(existsSync(join(dir, 'writer')) && !existsSync(join(dir, 'files')));
});

test('publication API: missing registry identity is not reseeded on restart', async t => {
  const f = await host(t);
  await f.turn();
  await f.app.close();
  const marker = join(f.root, 'fixture.json');
  unlinkSync(marker);
  const before = snapshot(f.destination);
  await assert.rejects(host(t, f.root), /Fixture unavailable/);
  assert.ok(!existsSync(marker));
  assert.deepEqual(snapshot(f.destination), before);
});
