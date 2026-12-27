import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkPath, limits } from '../src/git-base.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { temporary } from './helpers.ts';

// Owner side is test-only. No existing checkout, real identity or Git configuration.
function git(cwd: string, ...args: string[]) {
  return execFileSync('/usr/bin/git', args, { cwd, timeout: 5000, maxBuffer: 4 << 20,
    stdio: ['ignore', 'pipe', 'ignore'], env: {
      PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
      GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    } });
}

function setup(t: TestContext, format = 'sha256') {
  const root = temporary(t);
  const source = join(root, 'desktop');
  const state = join(root, 'service');
  mkdirSync(state, { mode: 0o700 });
  const registry = new ProjectRegistry(state);
  const id = 'example';
  const branch = 'main';
  const repo = join(state, 'projects', id, 'repo.git');
  const bundle = join(state, 'incoming', id + '.bundle');
  git(root, 'init', '--quiet', '--template=', '--initial-branch=main', `--object-format=${format}`, source);
  const src = (...args: string[]) => git(source, ...args);
  mkdirSync(join(source, 'src'));
  writeFileSync(join(source, 'src/number'), '21');
  writeFileSync(join(source, 'src/executable'), 'not a command', { mode: 0o700 });
  writeFileSync(join(source, 'empty'), '');
  writeFileSync(join(source, 'binary é'), Buffer.from([0, 255, 10, 0]));
  writeFileSync(join(source, '.gitignore'), 'ignored\n');
  writeFileSync(join(source, '.gitattributes'), 'src/number export-ignore filter=fixture\n');
  src('add', '--all');
  src('commit', '-qm', 'base');
  const commit = src('rev-parse', 'HEAD').toString().trim();
  function send(...refs: string[]) {
    const bytes = src('bundle', 'create', '-', ...(refs.length ? refs : ['refs/heads/main']));
    writeFileSync(bundle, bytes, { mode: 0o600 });
  }
  return { source, state, registry, id, branch, repo, bundle, src, commit, send, approval: { id, branch, commit } };
}

// Include the index, objects, refs, config and reflogs as well as working files.
function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    return [name, stat.ino, stat.nlink, stat.mode, stat.mtimeMs, stat.isFile() ? readFileSync(path) : null];
  });
}

for (const format of ['sha1', 'sha256']) {
  test(`projects: ${format} single-ref export, two isolated branches, unchanged dirty desktop`, async t => {
    const { source, state, registry, id, repo, bundle, src, commit, send, approval } = setup(t, format);
    const number = join(source, 'src/number');
    writeFileSync(number, 'staged change');
    writeFileSync(join(source, 'staged'), 'new staged');
    src('add', '--all');
    writeFileSync(number, 'unstaged change');
    writeFileSync(join(source, 'untracked'), 'not committed');
    writeFileSync(join(source, 'ignored'), 'not committed');
    src('config', 'filter.fixture.required', 'true');
    src('config', 'filter.fixture.smudge', '/nonexistent/fixture-filter');
    const before = snapshot(source);
    send();
    const registration = registry.register(approval);
    assert.equal(registration.objectFormat, format);
    assert.equal(registration.commit, commit);
    assert.deepEqual(registration.excluded, ['staged edits', 'unstaged edits', 'untracked and ignored working files', 'other refs']);
    assert.throws(() => registry.register(approval), /already registered/);
    unlinkSync(bundle); // simulate retiring the independent handoff artifact
    const reopened = new ProjectRegistry(state);
    assert.deepEqual(reopened.project(id), approval);
    const a = randomUUID();
    const b = randomUUID();
    assert.equal(reopened.createWorkspace(id, a).branch, `relay/${a}`);
    assert.equal(registry.createWorkspace(id, b).baseCommit, commit);
    assert.deepEqual(git(repo, 'for-each-ref', '--format=%(objectname) %(refname)').toString().trim().split('\n').sort(),
      ['main', `relay/${a}`, `relay/${b}`].map(ref => `${commit} refs/heads/${ref}`).sort());
    assert.equal(git(repo, 'rev-parse', '--is-bare-repository').toString(), 'true\n');
    assert.equal(git(repo, 'remote').length, 0);
    assert.ok(!existsSync(join(repo, 'objects/info/alternates')));

    await reopened.withWriter(id, a, async first => {
      assert.deepEqual(readdirSync(first).sort(), ['.gitattributes', '.gitignore', 'binary é', 'empty', 'src']);
      assert.equal(readFileSync(join(first, 'src/number'), 'utf8'), '21');
      assert.equal(lstatSync(join(first, 'src/executable')).mode & 0o777, 0o700);
      assert.equal(lstatSync(join(first, 'empty')).size, 0);
      assert.deepEqual(readFileSync(join(first, 'binary é')), Buffer.from([0, 255, 10, 0]));
      writeFileSync(join(first, 'src/number'), '42');
      writeFileSync(join(first, 'new'), 'only A');
      await assert.rejects(registry.withWriter(id, a, async () => assert.fail()), /busy/);
      await registry.withWriter(id, b, async second => {
        assert.notEqual(first, second);
        const paths = [number, join(first, 'src/number'), join(second, 'src/number')];
        assert.equal(new Set(paths.map(p => lstatSync(p).ino)).size, 3);
        assert.ok(paths.every(p => lstatSync(p).nlink === 1));
        assert.equal(readFileSync(paths[2]!, 'utf8'), '21');
        assert.ok(!existsSync(join(second, 'new')) && !existsSync(join(second, '.git')));
        unlinkSync(paths[2]!);
      });
    });
    assert.throws(() => registry.createWorkspace(id, a), /already exists/);
    await new ProjectRegistry(state).withWriter(id, a, async files => {
      assert.equal(readFileSync(join(files, 'src/number'), 'utf8'), '42');
      assert.equal(readFileSync(join(files, 'new'), 'utf8'), 'only A');
    });
    assert.deepEqual(snapshot(source), before);
  });
}

test('projects: reject invalid identities, wrong tips/refs, multiple refs and incomplete exports before registration', t => {
  const { registry, id, branch, commit, src, send, bundle, approval } = setup(t);
  for (const name of ['scratch', '../other', 'a/b', '--help', '']) {
    assert.throws(() => registry.register({ ...approval, id: name }), /project ID/);
  }
  for (const ref of ['HEAD', 'relay', 'relay/override', '--all', 'a..b', 'main^', '../dir', 'x.lock']) {
    assert.throws(() => registry.register({ ...approval, branch: ref }), /branch/);
  }
  for (const oid of ['', 'HEAD', commit.slice(0, 8), '0'.repeat(64)]) {
    assert.throws(() => registry.register({ ...approval, commit: oid }), /base commit/);
  }
  writeFileSync(bundle, 'not a bundle', { mode: 0o600 });
  assert.throws(() => registry.register(approval), /Git/);
  send();
  assert.throws(() => registry.register({ ...approval, branch: 'other' }), /approved/);
  assert.throws(() => registry.register({ ...approval, commit: 'b'.repeat(64) }), /approved/);
  src('branch', 'extra');
  send(`refs/heads/${branch}`, 'refs/heads/extra');
  assert.throws(() => registry.register(approval), /approved/);
  src('commit', '--allow-empty', '-qm', 'second');
  const second = src('rev-parse', 'HEAD').toString().trim();
  send(`${commit}..refs/heads/main`);
  assert.throws(() => registry.register({ ...approval, commit: second }), /Git/);
  assert.throws(() => registry.project(id));
  send();
  assert.equal(registry.register({ ...approval, commit: second }).commit, second);
});

test('projects: reject linked or public inbox data, alias roots and unsafe tree names', t => {
  const { state, registry, bundle, send, approval } = setup(t);
  send();
  const saved = bundle + '.saved';
  renameSync(bundle, saved);
  symlinkSync(saved, bundle);
  assert.throws(() => registry.register(approval));
  unlinkSync(bundle);
  linkSync(saved, bundle);
  assert.throws(() => registry.register(approval), /Unsafe/);
  unlinkSync(saved);
  chmodSync(bundle, 0o644);
  assert.throws(() => registry.register(approval), /Unsafe/);
  symlinkSync(state, state + '-alias');
  assert.throws(() => new ProjectRegistry(state + '-alias'), /canonical/);
  for (const path of ['../outside', '/tmp/outside', '.git/config', 'a/.GiT', 'dir//file', 'dir/./file', 'a\nb', 'a\\b']) {
    assert.throws(() => checkPath(path), /Unsafe/);
  }
});

test('projects: committed symlinks, gitlinks and oversized blobs fail closed, without touching source', t => {
  for (const kind of ['link', 'submodule', 'oversize']) {
    const { source, registry, src, commit, send, approval } = setup(t);
    if (kind === 'submodule') src('update-index', '--add', '--cacheinfo', `160000,${commit},entry`);
    else {
      if (kind === 'link') symlinkSync('../outside', join(source, 'entry'));
      else writeFileSync(join(source, 'entry'), Buffer.alloc(limits.file + 1));
      src('add', 'entry');
    }
    src('commit', '-qm', kind);
    send();
    const before = snapshot(source);
    assert.throws(() => registry.register({ ...approval, commit: src('rev-parse', 'HEAD').toString().trim() }), /regular|limits/);
    assert.deepEqual(snapshot(source), before);
  }
});

test('projects: interrupted writer blocks reuse across processes, without blocking another workspace', async t => {
  const { registry, id, send, approval, state } = setup(t);
  send();
  registry.register(approval);
  const a = randomUUID();
  const b = randomUUID();
  registry.createWorkspace(id, a);
  registry.createWorkspace(id, b);
  // Fixed trusted test child exits inside the lease, skipping the finally block.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { ProjectRegistry } from './projects.ts';
    const [root, id, agent] = process.argv.slice(1);
    await new ProjectRegistry(root).withWriter(id, agent, async () => process.exit(0));
  `, state, id, a], { cwd: new URL('../src/', import.meta.url), env: { PATH: '/usr/bin' }, timeout: 5000 });
  await assert.rejects(registry.withWriter(id, a, async () => assert.fail()), /interrupted/);
  await registry.withWriter(id, b, async path => assert.ok(existsSync(join(path, 'src/number'))));
  assert.ok(existsSync(join(state, 'agents', a, 'writer')));
});

test('projects: never reuse an existing ref or accept a symbolic alias as an independent branch', async t => {
  const { registry, id, send, approval, state, repo, commit } = setup(t);
  send();
  registry.register(approval);
  const a = randomUUID();
  const b = randomUUID();
  git(repo, 'update-ref', `refs/heads/relay/${a}`, commit);
  assert.throws(() => registry.createWorkspace(id, a), /update-ref/);
  assert.ok(!existsSync(join(state, 'agents', a, 'record.json')));
  assert.equal(git(repo, 'rev-parse', `refs/heads/relay/${a}`).toString().trim(), commit);
  registry.createWorkspace(id, b);
  git(repo, 'symbolic-ref', `refs/heads/relay/${b}`, 'refs/heads/main');
  await assert.rejects(registry.withWriter(id, b, async () => assert.fail()), /Git branch/);
});

test('projects: preserve edits on worker failure, block mismatched identities and unsafe reuse', async t => {
  const { registry, state, id, send, approval, bundle, repo } = setup(t);
  send();
  registry.register(approval);
  renameSync(bundle, join(state, 'incoming/second.bundle'));
  registry.register({ ...approval, id: 'second' });
  const agent = randomUUID();
  const dir = join(state, 'agents', agent);
  const files = join(dir, 'files');
  const blocked = async () => assert.fail('writer must not be called');
  assert.throws(() => registry.createWorkspace(id, '../source'), /workspace ID/);
  registry.createWorkspace(id, agent);
  await assert.rejects(registry.withWriter('second', agent, blocked), /identity mismatch/);
  await assert.rejects(registry.withWriter(id, agent, async path => {
    writeFileSync(join(path, 'edit'), 'keep');
    throw new Error('worker failed');
  }), /worker failed/);
  await registry.withWriter(id, agent, async path => assert.equal(readFileSync(join(path, 'edit'), 'utf8'), 'keep'));
  await assert.rejects(registry.withWriter(id, agent, async path => {
    symlinkSync('../record.json', join(path, 'link'));
  }), /Unsafe/);
  await assert.rejects(registry.withWriter(id, agent, blocked), /Unsafe/);
  unlinkSync(join(files, 'link'));
  linkSync(join(dir, 'record.json'), join(files, 'link'));
  await assert.rejects(registry.withWriter(id, agent, blocked), /Unsafe/);
  unlinkSync(join(files, 'link'));
  writeFileSync(join(files, '.git'), 'gitdir: ../other');
  await assert.rejects(registry.withWriter(id, agent, blocked), /Unsafe/);
  unlinkSync(join(files, '.git'));
  renameSync(files, files + '-saved');
  await assert.rejects(registry.withWriter(id, agent, blocked), /ENOENT/);
  symlinkSync(files + '-saved', files);
  await assert.rejects(registry.withWriter(id, agent, blocked), /canonical/);
  unlinkSync(files);
  renameSync(files + '-saved', files);
  git(repo, 'update-ref', '-d', `refs/heads/relay/${agent}`);
  await assert.rejects(registry.withWriter(id, agent, blocked), /Git/);
  assert.equal(readFileSync(join(files, 'edit'), 'utf8'), 'keep');
});
