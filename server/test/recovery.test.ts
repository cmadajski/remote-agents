import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { limits } from '../src/git-base.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { git, setup, snapshot } from './project-fixture.ts';

function fixture(t: TestContext, format = 'sha256') {
  const f = setup(t, format);
  f.send();
  f.registry.register(f.approval);
  unlinkSync(f.bundle);
  const agent = randomUUID();
  const dir = join(f.state, 'agents', agent);
  const record = f.registry.createWorkspace(f.id, agent);
  const status = () => new ProjectRegistry(f.state).reconcile(f.id, agent);
  return { ...f, dir, agent, record, status, files: join(dir, 'files'), store: join(dir, 'checkpoints') };
}

const blocked = async () => assert.fail('unprotected batch ran');
const text = (root: string, path: string) => readFileSync(join(root, path), 'utf8');

for (const format of ['sha1', 'sha256']) {
  test(`recovery: ${format} baseline, periodic and final survive complete tree deletion`, async t => {
    const { registry, source, state, repo, id, agent, record, status, files, store, commit } = fixture(t, format);
    const desktop = snapshot(source);
    const refs = git(repo, 'show-ref');
    const baseline = status().lastGood!;
    assert.deepEqual(baseline.workspace, record);
    assert.equal(baseline.workspace.baseCommit, commit);
    assert.equal(baseline.kind, 'baseline');
    assert.equal(baseline.sequence, 1);
    assert.equal(baseline.files.length, 6);
    assert.equal(lstatSync(join(store, baseline.id)).mode & 0o777, 0o600);
    assert.equal(lstatSync(store).mode & 0o777, 0o700);
    const binary = Buffer.from([0, 128, 10, 255]);
    const result = await registry.runBatches(id, agent, [async root => {
      assert.equal(root, files);
      writeFileSync(join(root, 'src/number'), '42');
      writeFileSync(join(root, 'src/新'), binary, { mode: 0o700 });
      unlinkSync(join(root, 'empty'));
      return 1;
    }, async root => {
      // Simulate a destructive next batch. The intermediate point already exists.
      assert.equal(readdirSync(store).filter(name => name.startsWith('0002-')).length, 1);
      unlinkSync(join(root, 'src/新'));
      writeFileSync(join(root, 'src/number'), '84');
      writeFileSync(join(root, 'new'), 'keep me');
      chmodSync(join(root, 'src/executable'), 0o600);
      return 2;
    }]);
    assert.deepEqual(result, [1, 2]);
    const { state: ready, points, lastGood } = status();
    assert.equal(ready, 'ready');
    assert.deepEqual(points.map(p => p.kind), ['baseline', 'periodic', 'final']);
    assert.ok(lastGood?.kind === 'final' && lastGood.outcome === 'succeeded');
    assert.deepEqual(lastGood.deleted, ['empty']);
    const retained = snapshot(files);
    const first = registry.restore(id, agent, baseline.id);
    assert.equal(text(first.path, 'src/number'), '21');
    assert.equal(lstatSync(join(first.path, 'empty')).size, 0);
    assert.deepEqual(snapshot(files), retained);
    const history = snapshot(store);
    rmSync(files, { recursive: true }); // only this synthetic fixture's working tree
    assert.equal(status().state, 'missing');
    const reopened = new ProjectRegistry(state);
    const periodic = reopened.restore(id, agent, points[1]!.id);
    assert.equal(text(periodic.path, 'src/number'), '42');
    assert.deepEqual(readFileSync(join(periodic.path, 'src/新')), binary);
    assert.equal(lstatSync(join(periodic.path, 'src/新')).mode & 0o777, 0o700);
    assert.ok(!existsSync(join(periodic.path, 'empty')));
    const restored = reopened.restore(id, agent, lastGood.id);
    assert.equal(text(restored.path, 'src/number'), '84');
    assert.equal(text(restored.path, 'new'), 'keep me');
    assert.deepEqual(readFileSync(join(restored.path, 'binary é')), Buffer.from([0, 255, 10, 0]));
    assert.ok(!existsSync(join(restored.path, 'src/新')) && !existsSync(join(restored.path, 'empty')));
    assert.equal(lstatSync(join(restored.path, 'src/executable')).mode & 0o777, 0o600);
    writeFileSync(join(restored.path, 'new'), 'comparison edit');
    const again = registry.restore(id, agent, lastGood.id);
    assert.notEqual(again.path, restored.path);
    assert.equal(text(again.path, 'new'), 'keep me');
    assert.equal(text(restored.path, 'new'), 'comparison edit');
    assert.ok(!existsSync(files));
    assert.deepEqual(snapshot(store), history);
    assert.deepEqual(snapshot(source), desktop);
    assert.deepEqual(git(repo, 'show-ref'), refs);
  });
}

test('recovery: coverage distinguishes tracked edits and deletions from excluded new files', async t => {
  const { registry, id, agent, status, files, store } = fixture(t);
  const sentinel = 'synthetic-do-not-capture';
  await registry.withWriter(id, agent, async root => {
    writeFileSync(join(root, '.gitignore'), 'ignored\nsrc/number\n*.skip\n');
    writeFileSync(join(root, 'src/number'), 'still tracked');
    writeFileSync(join(root, 'src/.gitignore'), 'local\n!ok.skip\n');
    mkdirSync(join(root, 'build'));
    for (const path of ['ignored', 'src/local', 'no.skip', '.env.local', 'src/api.key', 'build/result', 'x\u2028y.pem']) {
      writeFileSync(join(root, path), sentinel);
    }
    writeFileSync(join(root, 'src/ok.skip'), 'included');
    writeFileSync(join(root, ':literal'), 'included');
    unlinkSync(join(root, 'binary é'));
  });
  const point = status().lastGood!;
  assert.deepEqual(point.excluded, [
    { path: '.env.local', reason: 'secret-name' }, { path: 'build/result', reason: 'generated' },
    { path: 'ignored', reason: 'ignored' }, { path: 'no.skip', reason: 'ignored' },
    { path: 'src/api.key', reason: 'secret-name' }, { path: 'src/local', reason: 'ignored' },
    { path: 'x\u2028y.pem', reason: 'secret-name' },
  ]);
  assert.deepEqual(point.deleted, ['binary é']);
  assert.ok(!readFileSync(join(store, point.id)).includes(sentinel));
  const restored = registry.restore(id, agent, point.id);
  for (const { path } of point.excluded) {
    assert.ok(!existsSync(join(restored.path, path)));
    assert.equal(text(files, path), sentinel);
  }
  assert.equal(text(restored.path, 'src/number'), 'still tracked');
  assert.equal(text(restored.path, 'src/ok.skip'), 'included');
  assert.equal(text(restored.path, ':literal'), 'included');
});

test('recovery: no published workspace or writer without a verified committed baseline', async t => {
  const { registry, state, id, send, approval } = setup(t);
  send();
  registry.register(approval);
  const agent = randomUUID();
  const dir = join(state, 'agents', agent);
  const pending = join(dir, 'checkpoints/pending');
  // Corrupt the actual on-disk staging file between write and read-back.
  const fault = t.mock.method(fs, 'writeFileSync', (path: string, data: Buffer, options: fs.WriteFileOptions) => {
    writeFileSync(path, data, options);
    if (path === pending) writeFileSync(path, 'incomplete');
  });
  assert.throws(() => registry.createWorkspace(id, agent), /integrity/);
  fault.mock.restore();
  assert.ok(!existsSync(join(dir, 'record.json')));
  assert.deepEqual(readdirSync(join(dir, 'checkpoints')), ['pending']);
  await assert.rejects(registry.withWriter(id, agent, blocked), /ENOENT/);
  assert.throws(() => registry.createWorkspace(id, agent), /already exists/);

  const second = setup(t);
  writeFileSync(join(second.source, '.env'), 'synthetic only');
  second.src('add', '.env');
  second.src('commit', '-qm', 'secret name');
  second.send();
  second.registry.register({ ...second.approval, commit: second.src('rev-parse', 'HEAD').toString().trim() });
  assert.throws(() => second.registry.createWorkspace(second.id, randomUUID()), /secret-named/);
});

test('recovery: failure and cooperative stop preserve final edits, never run the next batch', async t => {
  const { registry, id, agent, status, files } = fixture(t);
  await assert.rejects(registry.runBatches(id, agent, [async root => {
    writeFileSync(join(root, 'attempt'), 'first');
    throw new Error('worker failed');
  }, blocked]), /worker failed/);
  const failed = status().lastGood!;
  assert.ok(failed.kind === 'final' && failed.outcome === 'failed');
  const stop = new AbortController();
  await assert.rejects(registry.runBatches(id, agent, [async root => {
    writeFileSync(join(root, 'attempt'), 'second');
    stop.abort();
  }, blocked], stop.signal), { name: 'AbortError' });
  const cancelled = status().lastGood!;
  assert.ok(cancelled.kind === 'final' && cancelled.outcome === 'cancelled');
  assert.equal(text(registry.restore(id, agent, failed.id).path, 'attempt'), 'first');
  assert.equal(text(registry.restore(id, agent, cancelled.id).path, 'attempt'), 'second');
  assert.equal(text(files, 'attempt'), 'second');
  assert.equal(status().state, 'ready');
});

test('recovery: process exit during publication leaves pending bytes, previous good point and surviving files', async t => {
  const { registry, state, id, agent, status, dir, files, store } = fixture(t);
  // Exit after a staged write, before verification/rename. No finally block runs.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { join } from 'node:path';
    import { ProjectRegistry } from './projects.ts';
    const [state, id, agent] = process.argv.slice(1);
    const registry = new ProjectRegistry(state);
    await registry.runBatches(id, agent, [async files => {
      fs.writeFileSync(join(files, 'src/number'), 'captured');
    }, async files => {
      fs.writeFileSync(join(files, 'src/number'), 'uncaptured');
      const write = fs.writeFileSync;
      fs.writeFileSync = (...args) => { write(...args); process.exit(0); };
    }]);
    process.exit(1);
  `, state, id, agent], { cwd: new URL('../src/', import.meta.url), env: { PATH: '/usr/bin' }, timeout: 5000 });
  const log = status();
  assert.equal(log.state, 'interrupted');
  assert.equal(log.pending, true);
  assert.equal(log.lastGood?.kind, 'periodic');
  assert.equal(log.points.length, 2);
  assert.ok(readFileSync(join(store, 'pending')).includes('uncaptured'));
  const before = snapshot(store);
  assert.throws(() => registry.restore(id, agent, 'pending'), /checkpoint ID/);
  await assert.rejects(registry.withWriter(id, agent, blocked), /interrupted/);
  assert.equal(text(registry.restore(id, agent, log.lastGood!.id).path, 'src/number'), 'captured');
  assert.equal(text(files, 'src/number'), 'uncaptured');
  assert.deepEqual(snapshot(store), before);
  assert.ok(existsSync(join(dir, 'writer')));
  assert.deepEqual(status(), log);
});

test('recovery: low-space preflight and ENOSPC during periodic publication stop writes without pruning', async t => {
  const { registry, id, agent, status, store, files } = fixture(t);
  const other = randomUUID();
  registry.createWorkspace(id, other);
  const pressure = t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
  await assert.rejects(registry.withWriter(id, other, blocked), /Insufficient free space/);
  pressure.mock.restore();
  await assert.rejects(registry.withWriter(id, other, blocked), /interrupted/);
  await registry.withWriter(id, agent, async root => writeFileSync(join(root, 'new'), 'protected'));
  const last = status().lastGood!;
  const fault = t.mock.method(fs, 'writeFileSync', (path: string, data: Buffer, options: fs.WriteFileOptions) => {
    assert.equal(path, join(store, 'pending'));
    writeFileSync(path, data.subarray(0, 40), options);
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  await assert.rejects(registry.runBatches(id, agent, [async path => {
    writeFileSync(join(path, 'new'), 'still here');
  }, blocked]), { code: 'ENOSPC' });
  fault.mock.restore();
  const log = status();
  assert.equal(log.state, 'incomplete');
  assert.equal(log.pending, true);
  assert.equal(log.lastGood?.id, last.id);
  assert.equal(lstatSync(join(store, 'pending')).size, 40);
  assert.equal(text(files, 'new'), 'still here');
  assert.equal(text(registry.restore(id, agent, last.id).path, 'new'), 'protected');
  await assert.rejects(registry.withWriter(id, agent, blocked), /interrupted/);
});

test('recovery: protect against out-of-band drift and a missing history tail even without a writer marker', async t => {
  const { registry, id, agent, status, files, store } = fixture(t);
  const baseline = status().lastGood!;
  await registry.withWriter(id, agent, async () => {}); // identical contents, different point
  const latest = status().lastGood!;
  unlinkSync(join(store, latest.id));
  assert.equal(status().state, 'damaged');
  assert.equal(status().lastGood?.id, baseline.id);
  await assert.rejects(registry.withWriter(id, agent, blocked), /damaged/);
  const second = fixture(t);
  writeFileSync(join(second.files, 'src/number'), 'uncheckpointed');
  assert.equal(second.status().state, 'changed');
  await assert.rejects(second.registry.withWriter(second.id, second.agent, blocked), /changed/);
  assert.equal(text(second.files, 'src/number'), 'uncheckpointed');
  assert.equal(text(files, 'src/number'), '21');
});

test('recovery: retain all verified points at the fixture ceiling, no silent rotation', async t => {
  const { registry, id, agent, status, store } = fixture(t);
  const baseline = status().lastGood!;
  await assert.rejects(registry.runBatches(id, agent, Array(32).fill(blocked)), /capacity/);
  assert.equal(status().state, 'ready');
  const batches = Array.from({ length: 31 }, (_, n) => async (root: string) => {
    if (n === 0) batches.push(blocked); // a caller cannot extend a preflighted plan
    writeFileSync(join(root, 'src/number'), String(n));
  });
  await registry.runBatches(id, agent, batches);
  const log = status();
  assert.equal(log.state, 'full');
  assert.equal(log.points.length, 32);
  const before = snapshot(store);
  await assert.rejects(registry.withWriter(id, agent, blocked), /capacity/);
  assert.deepEqual(snapshot(store), before);
  assert.equal(text(registry.restore(id, agent, baseline.id).path, 'src/number'), '21');
  assert.equal(text(registry.restore(id, agent, log.lastGood!.id).path, 'src/number'), '30');
});

test('recovery: lost Git refs block writing but not offline comparison from an independently verified point', async t => {
  const { registry, id, agent, repo, status, files } = fixture(t);
  await registry.withWriter(id, agent, async root => writeFileSync(join(root, 'change'), 'protected'));
  const point = status().lastGood!;
  for (const ref of [`relay/${agent}`, 'main']) {
    git(repo, 'update-ref', '-d', `refs/heads/${ref}`);
    assert.equal(status().state, 'git-unavailable');
    assert.equal(status().lastGood?.id, point.id);
    await assert.rejects(registry.withWriter(id, agent, blocked), /Git branch/);
    assert.equal(text(registry.restore(id, agent, point.id).path, 'change'), 'protected');
  }
  assert.equal(text(files, 'change'), 'protected');
  assert.equal(git(repo, 'for-each-ref').length, 0);
});

test('recovery: missing or redirected recovery directory is not followed or recreated', async t => {
  const { registry, id, agent, status, files, store } = fixture(t);
  const baseline = status().lastGood!;
  const before = snapshot(files);
  fs.renameSync(store, store + '-saved');
  assert.equal(status().state, 'damaged');
  assert.ok(!existsSync(store));
  symlinkSync(store + '-saved', store);
  assert.equal(status().state, 'damaged');
  assert.throws(() => registry.restore(id, agent, baseline.id), /canonical/);
  await assert.rejects(registry.withWriter(id, agent, blocked), /damaged/);
  assert.deepEqual(snapshot(files), before);
});

test('recovery: corrupt, foreign, linked and traversal checkpoints are not restorable', async t => {
  const { registry, id, agent, state, status, dir, files, store } = fixture(t);
  const baseline = status().lastGood!;
  await registry.withWriter(id, agent, async root => writeFileSync(join(root, 'new'), 'retained'));
  const last = status().lastGood!;
  const bad = join(store, last.id);
  const original = readFileSync(bad);
  writeFileSync(bad, original.subarray(0, -1));
  assert.equal(status().state, 'damaged');
  assert.equal(status().lastGood?.id, baseline.id);
  await assert.rejects(registry.withWriter(id, agent, blocked), /damaged/);
  assert.throws(() => registry.restore(id, agent, last.id), /integrity/);
  assert.throws(() => registry.restore(id, agent, '../record.json'), /checkpoint ID/);
  const other = randomUUID();
  registry.createWorkspace(id, other);
  const otherPoint = registry.reconcile(id, other).lastGood!;
  const foreign = join(state, 'agents', other, 'checkpoints', otherPoint.id);
  fs.copyFileSync(foreign, join(store, otherPoint.id));
  assert.throws(() => registry.restore(id, agent, otherPoint.id), /binding/);
  unlinkSync(bad);
  symlinkSync(foreign, bad);
  assert.throws(() => registry.restore(id, agent, last.id));
  unlinkSync(bad);
  linkSync(foreign, bad);
  assert.throws(() => registry.restore(id, agent, last.id), /Unsafe/);
  const end = original.indexOf(10);
  const header = JSON.parse(original.toString('utf8', 0, end));
  header.files[0].path = '../escaped';
  const forged = Buffer.concat([Buffer.from(JSON.stringify(header)), original.subarray(end)]);
  const forgedId = '0002-' + createHash('sha256').update(forged).digest('hex');
  writeFileSync(join(store, forgedId), forged, { mode: 0o600 });
  assert.throws(() => registry.restore(id, agent, forgedId), /Unsafe/);
  assert.ok(!readdirSync(dir).some(name => name.startsWith('restore-')));
  assert.equal(text(files, 'new'), 'retained');
  assert.equal(text(registry.restore(id, agent, baseline.id).path, 'src/number'), '21');
});

test('recovery: unsafe, oversized or missing final tree is an explicit gap, not a new checkpoint', async t => {
  const { registry, id, state } = fixture(t);
  for (const kind of ['symlink', 'hardlink', 'oversized', 'deleted']) {
    const agent = randomUUID();
    registry.createWorkspace(id, agent);
    const dir = join(state, 'agents', agent);
    const sentinel = join(dir, 'sentinel');
    writeFileSync(sentinel, 'unchanged');
    await assert.rejects(registry.withWriter(id, agent, async root => {
      const ignored = join(root, 'ignored');
      if (kind === 'symlink') symlinkSync(sentinel, ignored);
      if (kind === 'hardlink') linkSync(sentinel, ignored);
      if (kind === 'oversized') writeFileSync(ignored, Buffer.alloc(limits.file + 1));
      if (kind === 'deleted') rmSync(root, { recursive: true });
    }), /Unsafe|Oversized|ENOENT/);
    const log = registry.reconcile(id, agent);
    assert.equal(log.state, 'incomplete');
    assert.equal(log.lastGood?.kind, 'baseline');
    const copy = registry.restore(id, agent, log.lastGood!.id);
    assert.equal(text(copy.path, 'src/number'), '21');
    assert.equal(readFileSync(sentinel, 'utf8'), 'unchanged');
    await assert.rejects(registry.withWriter(id, agent, blocked), /interrupted/);
  }
});
