import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs, {
  chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { backupFixture, restoreFixture, stoppedDigest, verifyBackup } from '../src/offline-copy.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { mock, start, temporary } from './helpers.ts';
import { snapshot } from './project-fixture.ts';

const prior = process.umask(0o077); // same private creation modes as publication-main, in this test process only
after(() => { process.umask(prior); });
const stopped = { quiescent: true };
const state = 'publication-fixture';
const bundle = 'registry/incoming/publication-demo.bundle';
const launch = { projectId: 'publication-demo', environmentId: 'local-git', executionProfileId: 'fixture-edit',
  modelId: 'mock/fixture', prompt: 'First greeting' };
const host = (t: TestContext, root: string) => start(t, { ...mock(root), backend: { adapter: 'mock', publicationFixture: true } });

async function fixture(t: TestContext, second = false) {
  const source = temporary(t);
  const root = join(source, state);
  mkdirSync(root);
  const server = await host(t, root);
  const launchKey = randomUUID();
  try {
    const launched = await server.post('', launch, launchKey);
    assert.equal(launched.statusCode, 202);
    const { id, runId, latestSeq } = await server.waitFor(launched.json().id, 'succeeded');
    const path = `/${id}/publication`;
    async function commit(runId: string, message: string) {
      const proposal = { runId, message, action: 'commit_only' };
      const preview = await server.post(`${path}/preview`, proposal);
      assert.equal(preview.statusCode, 200);
      const body = { ...proposal, revision: preview.json().revision };
      const key = randomUUID();
      const result = await server.post(`${path}/confirm`, body, key);
      assert.equal(result.statusCode, 200);
      assert.equal(result.json().status, 'local_only');
      return { key, body, receipt: result.json() };
    }
    const first = await commit(runId, 'First local greeting');
    if (second) {
      assert.equal((await server.post(`/${id}/messages`, { prompt: 'Second greeting' })).statusCode, 202);
      const next = await server.waitFor(id, 'succeeded');
      await commit(next.runId, 'Second local greeting');
    }
    const status = await server.get(`/agents${path}`);
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().status, 'local_only');
    assert.equal(status.json().remoteTip, null);
    // Neither a missing stop nor a mistaken declaration should let a live WAL through.
    assert.throws(() => stoppedDigest(source, { quiescent: false }), /Stop all writers/);
    assert.throws(() => stoppedDigest(source, stopped), /clean stopped state/);
    const history = (await server.get('/history?limit=1')).json();
    return { source, root, launchKey, id, path, first, latestSeq, status: status.json(), history, events: await server.events(id) };
  } finally { await server.app.close(); }
}

function trust(source: string) { return { ...stopped, digest: stoppedDigest(source, stopped) }; }

test('offline copy: lose the stopped fixture, recover both commits, exact historical retry, keys, cursor and checkpoint', async t => {
  const { source, root, launchKey, id, path, first, latestSeq, status, history, events } = await fixture(t, true);
  assert.notEqual(first.receipt.localTip, status.localTip);
  const original = snapshot(source);
  const trusted = trust(source);
  const backup = temporary(t);
  backupFixture(source, backup, trusted);
  assert.deepEqual(snapshot(source), original);
  assert.equal(createHash('sha256').update(readFileSync(join(backup, 'manifest.json'))).digest('hex'), trusted.digest);
  const saved = snapshot(backup);
  const upload = readFileSync(join(root, bundle));
  rmSync(source, { recursive: true }); // simulate loss of only this test's entire temporary source
  assert.ok(!existsSync(source));
  verifyBackup(backup, trusted);
  const destination = temporary(t);
  const restored = restoreFixture(backup, destination, trusted);
  assert.deepEqual(trust(destination), trusted);
  assert.deepEqual(readFileSync(join(restored, bundle)), upload);
  const server = await host(t, restored);
  try {
    const retry = await server.post(`${path}/confirm`, first.body, first.key);
    assert.equal(retry.statusCode, 200);
    assert.deepEqual(retry.json(), first.receipt);
    assert.equal((await server.post(`${path}/confirm`, { ...first.body, message: 'Different' }, first.key)).json().code, 'key_conflict');
    assert.equal((await server.post('', launch, launchKey)).json().id, id);
    assert.deepEqual((await server.get(`/agents${path}`)).json(), status);
    assert.deepEqual((await server.get('/history?limit=1')).json(), history);
    assert.ok(history.nextBefore);
    const older = (await server.get(`/history?before=${history.nextBefore}`)).json();
    assert.equal(older.runs[0].id, first.body.runId);
    assert.equal(older.nextBefore, null);
    assert.deepEqual(await server.events(id), events);
    const page = (await server.get(`/agents/${id}/events?after=${latestSeq}`)).json();
    assert.ok(page.latestSeq > latestSeq);
    assert.deepEqual(page.events, events.slice(latestSeq));
    assert.deepEqual(page.events.map((e: { seq: number }) => e.seq),
      Array.from({ length: page.latestSeq - latestSeq }, (_, i) => latestSeq + i + 1));
    assert.equal(page.events.at(-1).type, 'run.settled');
    assert.deepEqual(await server.events(id, page.latestSeq), []);
  } finally { await server.app.close(); }
  const registry = new ProjectRegistry(join(restored, 'registry'));
  assert.equal(registry.reconcile(launch.projectId, id).state, 'ready');
  const comparison = registry.restore(launch.projectId, id, first.receipt.checkpoint);
  assert.ok(comparison.point.kind === 'final' && comparison.point.runId === first.body.runId);
  assert.equal(readFileSync(join(comparison.path, 'visits.txt'), 'utf8'), 'Visits: 1\n');
  assert.equal(readFileSync(join(restored, 'registry/agents', id, 'files/visits.txt'), 'utf8'), 'Visits: 2\n');
  verifyBackup(backup, trusted);
  assert.deepEqual(snapshot(backup), saved);
});

test('offline copy: no live, nested, reused, linked, broad-mode, unfinished or oversized inputs', async t => {
  const { source, root, id } = await fixture(t);
  const trusted = trust(source);
  const backup = temporary(t);
  const active = { ...trusted, quiescent: false };
  assert.throws(() => backupFixture(source, backup, active), /Stop all writers/);
  assert.throws(() => backupFixture(source, source, trusted), /fresh empty/);
  assert.throws(() => backupFixture(source, join(root, 'registry'), trusted), /test root/);
  const workspace = join(root, 'registry/agents', id);
  const held = temporary(t);
  const sentinel = join(held, 'sentinel');
  writeFileSync(sentinel, 'untouched');
  for (const name of ['writer', 'checkpoints/pending', 'publication.pending', 'invalid\\path', 'locked.lock']) {
    const path = join(workspace, name);
    mkdirSync(path);
    assert.throws(() => stoppedDigest(source, stopped), /unfinished/);
    renameSync(path, join(held, randomUUID()));
  }
  const extra = join(workspace, 'extra');
  symlinkSync(held, extra);
  assert.throws(() => backupFixture(source, backup, trusted), /Unsafe/);
  renameSync(extra, join(held, 'link'));
  linkSync(sentinel, extra);
  assert.throws(() => stoppedDigest(source, stopped), /Unsafe/);
  renameSync(extra, join(held, 'hardlink'));
  writeFileSync(extra, 'unexpected');
  assert.throws(() => backupFixture(source, backup, trusted), /digest/);
  chmodSync(extra, 0o644);
  assert.throws(() => stoppedDigest(source, stopped), /Unsafe/);
  chmodSync(extra, 0o600);
  truncateSync(extra, (4 << 20) + 1);
  assert.throws(() => stoppedDigest(source, stopped), /oversized/);
  renameSync(extra, join(held, 'large'));
  const checkpoints = join(workspace, 'checkpoints');
  const baseline = join(checkpoints, readdirSync(checkpoints).find(name => name.startsWith('0001-'))!);
  renameSync(baseline, join(held, 'baseline'));
  assert.throws(() => stoppedDigest(source, stopped), /checkpoint history/);
  renameSync(join(held, 'baseline'), baseline);
  renameSync(join(workspace, 'publication.json'), join(held, 'receipt'));
  assert.throws(() => stoppedDigest(source, stopped), /Incomplete/);
  assert.deepEqual(readdirSync(backup), []);
  assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
});

test('offline copy: independent manifest check rejects damage, unsafe metadata and a substituted digest before restore', async t => {
  const { source } = await fixture(t);
  const trusted = trust(source);
  const held = temporary(t);
  for (const damage of ['extra', 'missing', 'changed', 'mode', 'dir-mode', 'linked', 'manifest-mode', 'partial', 'malformed', 'resealed']) {
    const backup = temporary(t);
    backupFixture(source, backup, trusted);
    const file = join(backup, state, bundle);
    const manifest = join(backup, 'manifest.json');
    const expected = { ...trusted };
    switch (damage) {
      case 'extra': mkdirSync(join(backup, state, 'registry/extra')); break;
      case 'missing': renameSync(file, join(held, 'upload')); break;
      case 'changed': writeFileSync(file, Buffer.alloc(readFileSync(file).length)); break;
      case 'mode': chmodSync(file, 0o400); break;
      case 'dir-mode': chmodSync(join(backup, state), 0o755); break;
      case 'linked': linkSync(manifest, join(held, 'manifest')); break;
      case 'manifest-mode': chmodSync(manifest, 0o644); break;
      case 'partial': renameSync(manifest, join(held, 'unfinished')); break;
      case 'malformed':
        writeFileSync(manifest, '{"version":1,"entries":[{"path":"../escape"}]}');
        expected.digest = createHash('sha256').update(readFileSync(manifest)).digest('hex');
        break;
      case 'resealed': {
        // A consistent replacement payload + manifest still lacks the external digest.
        const forged = JSON.parse(readFileSync(manifest, 'utf8'));
        const upload = forged.entries.find((e: { path: string }) => e.path === bundle);
        const replacement = Buffer.alloc(upload.size);
        writeFileSync(file, replacement);
        upload.sha256 = createHash('sha256').update(replacement).digest('hex');
        writeFileSync(manifest, JSON.stringify(forged));
        assert.throws(() => verifyBackup(backup, trusted), /digest/);
        break;
      }
    }
    const destination = temporary(t);
    assert.throws(() => verifyBackup(backup, expected), damage);
    assert.throws(() => restoreFixture(backup, destination, expected), damage);
    assert.deepEqual(readdirSync(destination), []);
  }
});

test('offline copy: never overlay, consume a backup or clean up a failed copy', async t => {
  const { source } = await fixture(t);
  const trusted = trust(source);
  const backup = temporary(t);
  backupFixture(source, backup, trusted);
  const before = snapshot(backup);
  assert.throws(() => backupFixture(source, backup, trusted), /fresh empty/);
  assert.throws(() => restoreFixture(backup, backup, trusted), /fresh empty/);
  assert.throws(() => restoreFixture(backup, source, trusted), /fresh empty/);
  const destination = temporary(t);
  assert.throws(() => restoreFixture(backup, destination, { ...trusted, quiescent: false }), /Stop all writers/);
  // A simulated silent write fault must be caught by independent output verification.
  const bad = join(destination, state, bundle);
  const fault = t.mock.method(fs, 'writeFileSync', (file: string, bytes: Buffer, options: fs.WriteFileOptions) => {
    writeFileSync(file, file === bad ? Buffer.alloc(bytes.length) : bytes, options);
  });
  try { assert.throws(() => restoreFixture(backup, destination, trusted), /digest/); }
  finally { fault.mock.restore(); }
  assert.ok(existsSync(bad));
  assert.throws(() => restoreFixture(backup, destination, trusted), /fresh empty/);
  const fresh = temporary(t);
  restoreFixture(backup, fresh, trusted);
  assert.throws(() => restoreFixture(backup, fresh, trusted), /fresh empty/);
  assert.deepEqual(snapshot(backup), before);
});
