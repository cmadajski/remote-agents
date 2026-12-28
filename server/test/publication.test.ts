import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectRegistry } from '../src/projects.ts';
import type { Confirmation, Proposal } from '../src/publication.ts';
import { codingFixture, fakePodman, suite, write } from './coding-fixture.ts';
import { temporary } from './helpers.ts';
import { git, setup, snapshot } from './project-fixture.ts';

const only: Proposal = { action: 'commit_only', message: 'Double the input\n\nUse 42 🌊' };
const both: Proposal = { action: 'commit_and_push', message: 'Update the example' };
const existing: Proposal = { action: 'push_existing', message: '' };
const keep: Proposal = { action: 'keep_working', message: '' };
const rev = (repo: string, name: string) => git(repo, 'rev-parse', '--verify', name).toString().trim();
const number = (repo: string, ref: string) => git(repo, 'cat-file', 'blob', `${ref}:src/number`).toString();

function fixture(t: TestContext, format = 'sha256') {
  const f = setup(t, format);
  const { registry, id, repo, state } = f;
  f.send();
  registry.register(f.approval);
  const agent = randomUUID();
  const { branch } = registry.createWorkspace(id, agent);
  const dir = join(state, 'agents', agent);
  const files = join(dir, 'files');
  const destination = join(dirname(repo), 'destination.git');
  const edit = (content = '42') => registry.withWriter(id, agent, async root => writeFileSync(join(root, 'src/number'), content));
  const review = (proposal: Proposal) => registry.reviewPublication(id, agent, proposal);
  const request = (proposal: Proposal) => ({ ...proposal, revision: review(proposal).revision });
  const confirm = (body: Confirmation, key: string = randomUUID()) => registry.confirmPublication(id, agent, key, body);
  const status = () => registry.publicationStatus(id, agent);
  return { ...f, agent, dir, files, destination, ref: `refs/heads/${branch}`, edit, review, request, confirm, status };
}

for (const format of ['sha1', 'sha256']) {
  test(`publication ${format}: reviewed private commit, reopen, further work and all outgoing changes`, async t => {
    const f = fixture(t, format);
    const { registry, repo, id, agent, ref, destination, source, commit, state, dir } = f;
    const other = randomUUID();
    registry.createWorkspace(id, other);
    writeFileSync(join(source, 'src/number'), 'owner edit');
    const desktop = snapshot(source);
    const remoteId = registry.createFixtureDestination(id);
    assert.throws(() => registry.createFixtureDestination(id), /EEXIST/);
    const initial = snapshot(destination);
    await registry.withWriter(id, agent, async root => {
      writeFileSync(join(root, 'src/number'), '42\r\n');
      unlinkSync(join(root, 'empty'));
      chmodSync(join(root, 'src/executable'), 0o600);
      writeFileSync(join(root, 'src/éxample'), 'raw\n', { mode: 0o700 });
    });
    const history = snapshot(join(dir, 'checkpoints'));
    const working = snapshot(f.files);
    const preview = f.review(only);
    assert.equal(preview.tip, commit);
    assert.equal(preview.destination, null);
    assert.equal(preview.tests, 'not_run');
    assert.equal(preview.changes?.files.length, 4);
    assert.equal(preview.changes.files[0]!.kind, 'deleted');
    assert.equal(preview.changes.files.at(-1)!.newMode, '100755');
    assert.deepEqual(preview, f.review(only));
    const key = randomUUID();
    const body = { ...only, revision: preview.revision };
    const receipt = f.confirm(body, key);
    assert.equal(receipt.status, 'local_only');
    const first = receipt.localTip;
    assert.equal(first.length, commit.length);
    assert.notEqual(first, commit);
    assert.equal(rev(repo, ref), first);
    assert.equal(rev(repo, `${first}^`), commit);
    assert.equal(number(repo, ref), '42\r\n');
    assert.equal(git(repo, 'show', '-s', '--format=%B', first).toString().trimEnd(), only.message);
    assert.equal(git(repo, 'ls-tree', first, 'empty').length, 0);
    assert.match(git(repo, 'ls-tree', first, 'src/éxample').toString(), /^100755/);
    assert.match(git(repo, 'ls-tree', first, 'src/executable').toString(), /^100644/);
    assert.deepEqual(git(repo, 'cat-file', 'blob', `${ref}:binary é`), Buffer.from([0, 255, 10, 0]));
    assert.ok(!existsSync(join(repo, 'index')));
    assert.deepEqual(snapshot(destination), initial);
    assert.deepEqual(snapshot(f.files), working);
    assert.deepEqual(snapshot(join(dir, 'checkpoints')), history);
    const reopened = new ProjectRegistry(state);
    assert.equal(reopened.reconcile(id, agent).state, 'ready');
    assert.deepEqual(reopened.confirmPublication(id, agent, key, body), receipt);
    assert.throws(() => f.review(only), /No changes/);
    await reopened.withWriter(id, agent, async root => writeFileSync(join(root, 'src/number'), '84'));
    const combined = reopened.reviewPublication(id, agent, both);
    assert.deepEqual(combined.destination, { id: remoteId, branch: `relay/${agent}`, expectedTip: null });
    assert.deepEqual(combined.outgoing.map(c => c.id), [first]);
    assert.equal(combined.outgoing[0]!.message, only.message);
    assert.deepEqual(combined.outgoing[0]!.changes, preview.changes);
    assert.deepEqual(combined.changes?.files.map(x => x.path), ['src/number']);
    const pushed = f.confirm({ ...both, revision: combined.revision });
    assert.equal(pushed.status, 'pushed');
    assert.equal(rev(repo, ref), pushed.localTip);
    assert.equal(rev(destination, ref), pushed.localTip);
    assert.equal(rev(destination, `${ref}^`), first);
    assert.equal(number(destination, ref), '84');
    assert.equal(f.status().status, 'pushed');
    assert.deepEqual(f.confirm(body, key), receipt); // historical ack, not a reset
    assert.throws(() => f.review(existing), /No outgoing/);
    await f.edit('126');
    const follow = f.review(both);
    assert.equal(follow.destination!.expectedTip, pushed.localTip);
    assert.deepEqual(follow.outgoing, []);
    const next = f.confirm({ ...both, revision: follow.revision });
    assert.equal(next.status, 'pushed');
    assert.equal(rev(destination, `${ref}^`), pushed.localTip);
    assert.equal(rev(repo, `refs/heads/relay/${other}`), commit);
    for (const location of [repo, destination]) {
      assert.equal(rev(location, 'refs/heads/main'), commit);
      assert.equal(rev(location, 'HEAD'), commit);
      assert.equal(git(location, 'remote').length, 0);
      git(location, 'fsck', '--strict', '--no-progress');
    }
    assert.deepEqual(git(destination, 'for-each-ref', '--format=%(refname)').toString().trim().split('\n'),
      ['refs/heads/main', ref]);
    assert.deepEqual(snapshot(source), desktop);
    rmSync(f.files, { recursive: true });
    const restored = reopened.restore(id, agent, preview.checkpoint);
    assert.equal(readFileSync(join(restored.path, 'src/number'), 'utf8'), '42\r\n');
    assert.equal(rev(repo, ref), next.localTip);
  });

  test(`publication ${format}: actual rejected push, durable retry of exact commit with no new commit`, async t => {
    const f = fixture(t, format);
    const { repo, registry, id, agent, destination, ref, state } = f;
    registry.createFixtureDestination(id);
    await f.edit();
    const body = f.request(both);
    const key = randomUUID();
    // Force a real receive-pack rejection without hooks, network or a competing writer.
    mkdirSync(join(destination, 'refs/heads/relay'));
    const lock = join(destination, ref + '.lock');
    writeFileSync(lock, 'synthetic lock');
    const rejected = f.confirm(body, key);
    const saved = rejected.localTip;
    assert.equal(rejected.status, 'local_only');
    assert.equal(rev(repo, ref), saved);
    assert.equal(number(repo, saved), '42');
    assert.throws(() => rev(destination, ref));
    assert.equal(readFileSync(lock, 'utf8'), 'synthetic lock');
    unlinkSync(lock);
    const restarted = new ProjectRegistry(state);
    assert.deepEqual(restarted.confirmPublication(id, agent, key, body), rejected);
    assert.throws(() => rev(destination, ref));
    assert.throws(() => f.confirm(body), /No changes|Stale/);
    const review = restarted.reviewPublication(id, agent, existing);
    assert.deepEqual(review.outgoing.map(c => c.id), [saved]);
    assert.equal(review.changes, null);
    const retry = { ...existing, revision: review.revision };
    const second = randomUUID();
    assert.throws(() => f.confirm(retry, key), /key conflict/);
    const receipt = f.confirm(retry, second);
    assert.equal(receipt.status, 'pushed');
    assert.equal(receipt.localTip, saved);
    assert.equal(rev(destination, ref), saved);
    assert.equal(rev(repo, ref), saved);
    assert.equal(rev(repo, `${ref}^`), f.commit);
    const remote = snapshot(destination);
    assert.deepEqual(new ProjectRegistry(state).confirmPublication(id, agent, second, retry), receipt);
    assert.deepEqual(snapshot(destination), remote);
  });
}

test('publication: local-only work needs no destination; net-clean history still requires review of both commits', async t => {
  const f = fixture(t);
  const { registry, id, agent, destination, ref, commit } = f;
  await f.edit('intermediate');
  assert.throws(() => f.review(both), /ENOENT/);
  const first = f.confirm(f.request(only));
  assert.equal(f.status().status, 'local_only');
  assert.ok(!existsSync(destination));
  await f.edit('21');
  const last = f.confirm(f.request({ ...only, message: 'Revert the example' }));
  assert.equal(rev(f.repo, `${last.localTip}^{tree}`), rev(f.repo, `${commit}^{tree}`));
  registry.createFixtureDestination(id);
  const view = f.review(existing);
  assert.deepEqual(view.outgoing.map(c => c.id), [first.localTip, last.localTip]);
  assert.match(view.outgoing[0]!.changes.files[0]!.diff, /\+intermediate/);
  assert.match(view.outgoing[1]!.changes.files[0]!.diff, /-intermediate/);
  const body = { ...existing, revision: view.revision };
  const other = randomUUID();
  const sibling = registry.createWorkspace(id, other);
  await registry.withWriter(id, other, async root => writeFileSync(join(root, 'src/number'), 'other'));
  const second = registry.reviewPublication(id, other, both);
  registry.confirmPublication(id, other, randomUUID(), { ...both, revision: second.revision });
  assert.equal(f.confirm(body).status, 'pushed');
  assert.equal(rev(destination, ref), last.localTip);
  assert.equal(number(destination, `refs/heads/${sibling.branch}`), 'other');
  assert.equal(rev(destination, 'HEAD'), commit);
  await f.edit('dirty');
  assert.throws(() => registry.reviewPublication(id, agent, existing), /Uncommitted/);
});

test('publication: low-space preflight and a damaged ledger cannot overwrite refs or the recovery history', async t => {
  const f = fixture(t);
  await f.edit();
  const body = f.request(only);
  const before = f.registry.reconcile(f.id, f.agent).lastGood!;
  const pressure = t.mock.method(fs, 'statfsSync', () => ({ bavail: 0, bsize: 4096 }));
  assert.throws(() => f.confirm(body), /Insufficient free space/);
  pressure.mock.restore();
  assert.equal(rev(f.repo, f.ref), f.commit);
  const saved = f.confirm(body);
  const ledger = join(f.dir, 'publication.json');
  writeFileSync(ledger, readFileSync(ledger, 'utf8').replace('local_only', 'pushed'));
  assert.throws(() => f.review(existing), /ledger/);
  await assert.rejects(f.edit('must not run'), /ledger/);
  assert.equal(rev(f.repo, f.ref), saved.localTip);
  assert.equal(f.registry.reconcile(f.id, f.agent).state, 'git-unavailable');
  const restored = f.registry.restore(f.id, f.agent, before.id);
  assert.equal(readFileSync(join(restored.path, 'src/number'), 'utf8'), '42');
});

test('publication: revision binds action, message, current run, agent, destination and workspace bytes', async t => {
  const f = fixture(t);
  const { registry, id, agent, files, repo, ref, commit, destination } = f;
  const other = randomUUID();
  registry.createWorkspace(id, other);
  registry.createFixtureDestination(id);
  assert.throws(() => f.review(both), /final checkpoint/);
  await f.edit();
  await registry.withWriter(id, other, async root => writeFileSync(join(root, 'src/number'), '42'));
  const body = f.request(both);
  const refuse = (input: Confirmation) => assert.throws(() => f.confirm(input), /Stale/);
  refuse({ ...body, action: 'commit_only' });
  refuse({ ...body, message: 'Changed' });
  refuse({ ...body, revision: '0'.repeat(64) }); // an unrelated or demo revision
  assert.throws(() => registry.confirmPublication(id, other, randomUUID(), body), /Stale/);
  assert.throws(() => f.confirm(body, 'not-uuid'), /Invalid/);
  for (const extra of [{ branch: 'main' }, { ref: ref + ':main' }, { destination: 'other' },
    { force: true }, { path: 'src' }, { action: 'push' }, { action: 'merge' }, { decision: 'approve' },
    { message: '\n ' }, { message: 'bad\0message' }, { message: 'long'.repeat(300) }, { message: 'token=fixture' }]) {
    assert.throws(() => f.confirm({ ...body, ...extra } as Confirmation), /Invalid/);
  }
  const destId = join(destination, 'fixture-id');
  const expected = readFileSync(destId);
  writeFileSync(destId, randomUUID());
  assert.throws(() => f.confirm(body), /identity/);
  writeFileSync(destId, expected);
  writeFileSync(join(files, 'src/number'), 'uncaptured');
  assert.throws(() => f.confirm(body), /changed/);
  writeFileSync(join(files, 'src/number'), '42');
  await registry.withWriter(id, agent, async () => {}); // exact same bytes, newer final checkpoint
  refuse(body);
  const current = f.request(both);
  const kept = f.confirm(f.request(keep));
  assert.equal(kept.status, 'kept');
  assert.equal(kept.localTip, commit);
  refuse(current);
  await f.edit('43');
  assert.equal(rev(repo, ref), commit);
  assert.throws(() => rev(destination, ref));
  assert.equal(registry.reconcile(id, agent).state, 'ready');
});

test('publication: exclusive writer, failed turns, pending checkpoints and unsafe trees block mutation', async t => {
  const f = fixture(t);
  await f.edit();
  const body = f.request(only);
  await assert.rejects(f.registry.withWriter(f.id, f.agent, async () => {
    assert.throws(() => f.review(only), /busy/);
    assert.throws(() => f.confirm(body), /busy/);
    throw new Error('failed run');
  }), /failed run/);
  assert.throws(() => f.review(only), /Successful final/);
  await f.edit('next');
  const pending = join(f.dir, 'checkpoints/pending');
  writeFileSync(pending, 'incomplete');
  assert.throws(() => f.review(only), /incomplete/);
  unlinkSync(pending);
  symlinkSync('../record.json', join(f.files, 'bad-link'));
  assert.throws(() => f.review(only), /Unsafe/);
  assert.equal(rev(f.repo, f.ref), f.commit);
  assert.equal(f.registry.reconcile(f.id, f.agent).state, 'unsafe');
});

test('publication: exclusion, content, CI, binary and truncation policy applies before commit or preview', async t => {
  const f = fixture(t);
  const { registry, id, agent } = f;
  let last: string | undefined;
  for (const [path, data] of [['.env.local', 'excluded'], ['ignored', 'excluded'], ['build/generated', 'excluded'],
    ['.github/workflows/example.yml', 'synthetic'], ['.gitignore', 'new rules'], ['secret.txt', 'RELAY_TEST_SECRET'],
    ['src/number', 'RELAY_TEST_SECRET\n' + 'context\n'.repeat(8)], ['file', 'a\0b'], ['wide', 'c'.repeat(8200)]] as const) {
    await registry.withWriter(id, agent, async root => {
      if (last && last !== 'src/number' && last !== '.gitignore') unlinkSync(join(root, last));
      writeFileSync(join(root, '.gitignore'), 'ignored\n');
      writeFileSync(join(root, 'src/number'), '42');
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), data);
    });
    last = path;
    assert.throws(() => f.review(only), /coverage|Sensitive|excluded/);
    assert.equal(rev(f.repo, f.ref), f.commit);
  }
});

test('publication: no adoption of existing refs, deleted branches, rewinds, aliases or a changed default branch', async t => {
  const f = fixture(t);
  const { registry, id, repo, commit, ref, destination } = f;
  registry.createFixtureDestination(id);
  await f.edit();
  const before = f.request(both);
  git(destination, 'symbolic-ref', 'HEAD', ref);
  assert.throws(() => f.confirm(before), /metadata/);
  git(destination, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(destination, 'symbolic-ref', ref, 'refs/heads/main');
  assert.throws(() => f.confirm(before), /Git branch/);
  git(destination, 'update-ref', '--no-deref', ref, commit);
  assert.throws(() => f.confirm(before), /remote tip/);
  assert.equal(rev(repo, ref), commit);
  // Remove only the deliberate, unauthorized test ref to run a fresh review.
  git(destination, 'update-ref', '-d', ref);
  const saved = f.confirm(f.request(both)).localTip;
  await f.edit('43');
  const next = f.request(both);
  git(destination, 'update-ref', ref, commit);
  assert.throws(() => f.confirm(next), /remote tip/);
  assert.equal(f.status().status, 'remote_unknown');
  git(destination, 'update-ref', '-d', ref);
  assert.throws(() => f.review(both), /remote tip/);
  assert.equal(rev(repo, ref), saved);
  git(repo, 'update-ref', ref, commit);
  assert.throws(() => f.review(only), /local Git branch/);
  assert.equal(registry.reconcile(id, f.agent).state, 'git-unavailable');
  assert.equal(rev(destination, 'HEAD'), commit);
});

test('publication: refuse config overrides and redirected destinations; no hooks on sender or receiver', async t => {
  const f = fixture(t);
  const { registry, id, repo, destination } = f;
  registry.createFixtureDestination(id);
  await f.edit();
  const body = f.request(both);
  for (const location of [repo, destination]) {
    const config = join(location, 'config');
    const original = readFileSync(config, 'utf8');
    writeFileSync(config, original + '[url "file:///not-a-destination"]\n\tinsteadOf = ../destination.git\n');
    assert.throws(() => f.confirm(body), /Git metadata/);
    writeFileSync(config, original);
    mkdirSync(join(location, 'hooks'));
    for (const name of ['pre-commit', 'pre-push', 'pre-receive', 'post-receive', 'update', 'reference-transaction']) {
      writeFileSync(join(location, 'hooks', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    }
  }
  renameSync(destination, destination + '-saved');
  symlinkSync(destination + '-saved', destination);
  assert.throws(() => f.confirm(body), /canonical/);
  unlinkSync(destination);
  renameSync(destination + '-saved', destination);
  assert.equal(f.confirm(body).status, 'pushed');
  assert.equal(number(destination, f.ref), '42');
});

// Always call real Git against the private fixture. Only perturb the result
// after receive-pack exits, to model lost acknowledgements and outages.
function intercept(t: TestContext, after: (result: ReturnType<typeof spawnSync>) => void) {
  return t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], options: SpawnSyncOptions) => {
    const result = spawnSync(command, args, options);
    if (args.includes('push')) after(result);
    return result;
  });
}

test('publication: successful delivery despite lost reply is reconciled, not retried', async t => {
  const f = fixture(t);
  f.registry.createFixtureDestination(f.id);
  await f.edit();
  const body = f.request(both);
  const key = randomUUID();
  let sends = 0;
  intercept(t, result => { sends++; result.status = 1; });
  const saved = f.confirm(body, key);
  assert.equal(saved.status, 'pushed');
  assert.equal(saved.localTip, rev(f.destination, f.ref));
  assert.deepEqual(f.confirm(body, key), saved);
  assert.throws(() => f.review(existing), /No outgoing/);
  assert.equal(sends, 1);
});

test('publication: offline acknowledgement remains unknown until a fresh inspection of the exact destination', async t => {
  const f = fixture(t);
  f.registry.createFixtureDestination(f.id);
  await f.edit();
  const body = f.request(both);
  const key = randomUUID();
  const offline = f.destination + '-offline';
  const fault = intercept(t, () => renameSync(f.destination, offline));
  const receipt = f.confirm(body, key);
  fault.mock.restore();
  assert.equal(receipt.status, 'remote_unknown');
  assert.equal(f.status().status, 'remote_unknown');
  assert.equal(rev(f.repo, f.ref), receipt.localTip);
  assert.throws(() => f.review(existing), /ENOENT/);
  renameSync(offline, f.destination);
  assert.deepEqual(f.confirm(body, key), receipt); // immutable original receipt
  assert.equal(f.status().status, 'pushed');
  assert.throws(() => f.review(existing), /No outgoing/);
  assert.equal(rev(f.destination, f.ref), receipt.localTip);
});

test('publication: uncertain receiver shutdown retains the durable marker and original snapshot', async t => {
  const f = fixture(t);
  f.registry.createFixtureDestination(f.id);
  await f.edit();
  const view = f.review(both);
  intercept(t, result => { result.signal = 'SIGTERM'; });
  assert.throws(() => f.confirm({ ...both, revision: view.revision }), /Remote status unknown/);
  assert.equal(f.registry.reconcile(f.id, f.agent).state, 'interrupted');
  assert.throws(() => f.review(existing), /interrupted/);
  assert.equal(number(f.repo, f.ref), '42');
  assert.equal(readFileSync(join(f.registry.restore(f.id, f.agent, view.checkpoint).path, 'src/number'), 'utf8'), '42');
});

test('publication: process loss after local CAS leaves work blocked, never automatically pushes', async t => {
  const f = fixture(t);
  f.registry.createFixtureDestination(f.id);
  await f.edit();
  const body = f.request(both);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import childProcess from 'node:child_process';
    import { ProjectRegistry } from './projects.ts';
    const [state, id, agent, key, body] = process.argv.slice(1);
    const run = childProcess.spawnSync;
    childProcess.spawnSync = (...args) => {
      const result = run(...args);
      if (args[1].includes('update-ref') && result.status === 0) process.exit(0);
      return result;
    };
    new ProjectRegistry(state).confirmPublication(id, agent, key, JSON.parse(body));
    process.exit(1);
  `, f.state, f.id, f.agent, randomUUID(), JSON.stringify(body)],
  { cwd: new URL('../src/', import.meta.url), env: { PATH: '/usr/bin' }, timeout: 5000 });
  const restarted = new ProjectRegistry(f.state);
  assert.equal(restarted.reconcile(f.id, f.agent).state, 'interrupted');
  assert.equal(number(f.repo, f.ref), '42');
  assert.equal(readFileSync(join(f.files, 'src/number'), 'utf8'), '42');
  assert.throws(() => f.confirm(body), /interrupted/);
  assert.throws(() => rev(f.destination, f.ref));
});

test('publication: scoped coding workspace requires a successful test on the exact final checkpoint', async t => {
  const f = codingFixture(temporary(t));
  const { registry, agent, id, job } = f;
  registry.createFixtureDestination(id);
  const fake = fakePodman(f.files);
  async function turn(test: boolean) {
    const outcome = await registry.runCoding(id, job, fake.invoke, (_profile, dispatch) => async () => {
      if (test) await dispatch(suite);
      else await dispatch(write);
      return { state: 'succeeded' };
    });
    fake.verify();
    assert.equal(outcome.state, 'succeeded');
  }
  await turn(false);
  assert.throws(() => registry.reviewPublication(id, agent, both), /tested/);
  await turn(true);
  const review = registry.reviewPublication(id, agent, both);
  assert.equal(review.tests, 'passed'); // simulated by the offline double
  assert.ok(review.changes?.files.some(f => f.path === 'src/answer.py'));
  const result = registry.confirmPublication(id, agent, randomUUID(), { ...both, revision: review.revision });
  assert.equal(result.status, 'pushed');
  assert.equal(registry.reconcile(id, agent).state, 'ready');
});
