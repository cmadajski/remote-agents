import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseRequest, type Dispatch, type Profile } from '../src/coding.ts';
import type { CodingPi } from '../src/coding-runner.ts';
import { ProjectRegistry } from '../src/projects.ts';
import type { Podman } from '../src/sandbox.ts';
import { codingFixture, fakePodman, read, reopen, suite, write } from './coding-fixture.ts';
import { temporary } from './helpers.ts';
import { git, snapshot } from './project-fixture.ts';

const never: CodingPi = () => assert.fail('Pi must not start');
const success = { state: 'succeeded' } as const;
function fixture(t: TestContext, profile: Profile = 'project-write') {
  const f = codingFixture(temporary(t), profile);
  const pod = fakePodman(f.files, profile);
  t.after(() => {
    // Only the offline double: there can be no running containers.
    for (const path of pod.roots) rmSync(path, { force: true, recursive: true });
    pod.verify();
  });
  const run = (pi: CodingPi, invoke: Podman = pod.invoke) => new ProjectRegistry(f.state).runCoding(f.id, f.job, invoke, pi);
  const status = () => f.registry.reconcile(f.id, f.agent);
  return { ...f, run, status, pod };
}

test('coding: exact tool schemas and profiles reject unscoped or oversized inputs', () => {
  assert.deepEqual(parseRequest('read-only', read), read);
  for (const value of [write, suite, { name: 'bash', args: { command: 'no' } }, { name: 'fixture_read', args: {} }]) {
    assert.throws(() => parseRequest('read-only', value));
  }
  for (const value of [null, [], { ...write, agent: randomUUID() }, { ...suite, args: { command: 'no' } },
    { ...read, args: { ...read.args, image: 'no' } }, { name: 'project_write', args: { path: 'x' } },
    ...[42, null, 'x\0', 'x'.repeat(16385), 'é'.repeat(8193), '\ud800'].map(content => ({ ...write, args: { path: 'x', content } }))]) {
    assert.throws(() => parseRequest('project-write', value));
  }
  for (const path of ['', '.', '/etc/passwd', '../sibling', 'a/../file', '.git/config', 'a//b', '\\file', 'a\nb',
    '.env', 'src/--option', 'file;ls', 'b'.repeat(256), 'dir/'.repeat(16) + 'file']) {
    assert.throws(() => parseRequest('project-write', { ...read, args: { path } }));
  }
});

test('coding: one lease, verified edits before tests, terminal teardown and fresh follow-up with retained files', async t => {
  const { run, dir, agent, files, source, repo, status, registry, id, pod } = fixture(t);
  const before = snapshot(source);
  const refs = git(repo, 'show-ref');
  let saved: Dispatch | undefined;
  assert.deepEqual(await run((scope, dispatch) => async job => {
    saved = dispatch;
    assert.equal(scope, 'project-write');
    assert.equal(job.requireHistory, false);
    assert.equal(job.id, agent);
    assert.ok(existsSync(join(dir, 'writer/container.json')));
    await assert.rejects(run(never), /busy/);
    await assert.rejects(registry.withWriter(id, agent, async () => assert.fail()), /scoped/);
    assert.deepEqual(await dispatch(read), { ok: true, text: '21' });
    assert.deepEqual(await dispatch(write), { ok: true, text: 'written' });
    assert.ok(readdirSync(join(dir, 'checkpoints')).some(n => n.startsWith('0002-')));
    assert.deepEqual(await dispatch(suite), { ok: true, text: 'passed' });
    assert.equal(pod.removed.length, 2);
    assert.ok(!existsSync(join(dir, 'writer/container.json')) && existsSync(join(dir, 'writer')));
    return success;
  }), success);
  await assert.rejects(saved!(read), /unavailable/);
  const log = status();
  assert.equal(log.state, 'ready');
  assert.deepEqual(log.points.map(p => p.kind), ['baseline', 'periodic', 'final']);
  const copy = registry.restore(id, agent, log.points[1]!.id);
  assert.equal(readFileSync(join(copy.path, 'src/answer.py'), 'utf8'), write.args.content);
  assert.deepEqual(await run((scope, dispatch) => async job => {
    assert.equal(scope, 'project-write');
    assert.equal(job.requireHistory, true);
    assert.equal((await dispatch(reopen)).text, write.args.content);
    return success;
  }), success);
  assert.equal(new Set(pod.removed).size, 3);
  assert.equal(new Set(pod.creates.map(args => args[1])).size, 3);
  assert.deepEqual(pod.creates.map(args => args.some(flag => flag.includes(':/work:rw,'))), [true, false, true]);
  for (const root of pod.roots) assert.ok(!existsSync(root));
  assert.deepEqual(snapshot(source), before);
  assert.deepEqual(git(repo, 'show-ref'), refs);
  assert.ok(!existsSync(join(files, '.git')));
});

test('coding: read-only scope is bound to the agent and checked before dispatch and on reopen', async t => {
  const { run, status, agent, dir, registry, id, job, pod, files } = fixture(t, 'read-only');
  const before = snapshot(files);
  const attempt = await run((scope, dispatch) => async () => {
    assert.equal(scope, 'read-only');
    assert.equal((await dispatch(read)).text, '21');
    await assert.rejects(dispatch(write), /unavailable/);
    return success; // a swallowed policy error must still fail the run
  });
  assert.equal(attempt.state, 'failed');
  assert.deepEqual(pod.requests, [{ name: 'probe', args: {} }, read]);
  assert.deepEqual(snapshot(files), before);
  assert.equal(status().state, 'ready');
  const plain = randomUUID();
  registry.createWorkspace(id, plain);
  await assert.rejects(registry.runCoding(id, { ...job, id: plain }, pod.invoke, never), /profile/);
  assert.throws(() => registry.createWorkspace(id, randomUUID(), 'expanded' as Profile), /profile/);
  const record = join(dir, 'record.json');
  writeFileSync(record, readFileSync(record, 'utf8').replace('read-only', 'project-write'));
  assert.equal(registry.reconcile(id, agent).state, 'damaged');
  await assert.rejects(run(never), /damaged/);
  assert.equal(pod.creates.length, 1);
});

test('coding: reject ignored, generated and secret-named edits before handing bytes to the runner', async t => {
  const { run, pod, files } = fixture(t);
  for (const path of ['ignored', 'src/key.pem', 'build/output']) {
    const attempt = await run((_, dispatch) => async () => {
      await dispatch({ name: 'project_write', args: { path, content: 'synthetic' } });
      return success;
    });
    assert.equal(attempt.state, 'failed');
  }
  assert.deepEqual(pod.requests, Array(3).fill({ name: 'probe', args: {} }));
  symlinkSync('../record.json', join(files, 'bad'));
  await assert.rejects(run(never), /Unsafe/);
  assert.equal(pod.creates.length, 3);
});

test('coding: no fallback on lost create reply, failed startup, bad probe or malformed tool output', async t => {
  for (const fault of ['create', 'start', 'probe', 'reply']) {
    const { run, pod, files, status } = fixture(t);
    const before = snapshot(files);
    const pi: CodingPi = (_, dispatch) => async () => { await dispatch(read); return success; };
    const outcome = await run(fault === 'reply' ? pi : never, async (...args) => {
      const reply = await pod.invoke(...args);
      if (args[0][2] === fault) throw new Error('private diagnostics');
      if (args[0][2] === 'exec' && JSON.parse(args[2]!).name === (fault === 'probe' ? 'probe' : 'project_read')) {
        return 'private diagnostics';
      }
      return reply;
    });
    assert.equal(outcome.state, 'failed');
    assert.ok(!JSON.stringify(outcome).includes('private'));
    assert.deepEqual(snapshot(files), before);
    assert.equal(pod.removed.length, 1);
    const point = status().lastGood;
    assert.ok(point?.kind === 'final' && point.outcome === 'failed');
  }
});

test('coding: a failed start does not invent Pi history, but an accepted prompt requires it', async t => {
  const { run, pod } = fixture(t);
  const outcome = await run(never, async (...args) => {
    if (args[0][2] === 'start') throw new Error('stopped');
    return pod.invoke(...args);
  });
  assert.equal(outcome.state, 'failed');
  const history: boolean[] = [];
  for (let n = 0; n < 2; n++) await run(() => async job => {
    history.push(job.requireHistory);
    job.running();
    return { state: 'failed' };
  });
  assert.deepEqual(history, [false, true]);
});

test('coding: a false write acknowledgement blocks the next tool and leaves the baseline intact', async t => {
  const { run, pod, status } = fixture(t);
  await assert.rejects(run((_, dispatch) => async () => {
    await dispatch(write);
    await dispatch(suite);
    return success;
  }, async (...args) => {
    if (args[0][2] === 'exec' && JSON.parse(args[2]!).name === 'project_write') {
      return JSON.stringify({ ok: true, text: 'written' });
    }
    return pod.invoke(...args);
  }), /checkpoint incomplete/);
  assert.equal(pod.creates.length, 1);
  assert.equal(status().state, 'incomplete');
  assert.equal(status().lastGood?.kind, 'baseline');
});

test('coding: abort during exec waits for verified removal and checkpoints surviving edits as cancelled', async t => {
  const { run, pod, files, controller, status } = fixture(t);
  const outcome = await run((_, dispatch) => async () => { await dispatch(write); return success; }, async (...args) => {
    const reply = await pod.invoke(...args);
    if (args[0][2] === 'exec' && JSON.parse(args[2]!).name === 'project_write') {
      controller.abort();
      args[3]!.throwIfAborted(); // command response lost after side effect
    }
    return reply;
  });
  assert.equal(outcome.state, 'cancelled');
  assert.equal(pod.removed.length, 1);
  assert.equal(readFileSync(join(files, 'src/answer.py'), 'utf8'), write.args.content);
  const final = status().lastGood;
  assert.ok(final?.kind === 'final' && final.outcome === 'cancelled');
  assert.ok(final.files.some(f => f.path === 'src/answer.py'));
});

test('coding: uncertain ownership, mount or removal leaves the lease, no capture of a possibly active tree', async t => {
  for (const fault of ['identity', 'mount', 'remove']) {
    const { run, pod, status, dir } = fixture(t);
    const pi: CodingPi = (_, dispatch) => async () => { await dispatch(read); return success; };
    await assert.rejects(run(fault === 'remove' ? pi : never, async (...args) => {
      if (fault === 'remove' && args[0][2] === 'rm') throw new Error('lost cleanup reply');
      const result = await pod.invoke(...args);
      if (args[0][2] === 'container') {
        if (fault === 'identity') return 'foreign';
        if (fault === 'mount' && args[0].includes('--format={{json .Mounts}}')) return '[]';
      }
      return result;
    }), /cleanup uncertain/);
    assert.equal(pod.removed.length, 0);
    assert.ok(existsSync(join(dir, 'writer/container.json')));
    assert.ok(existsSync(pod.roots[0]!));
    assert.equal(status().points.length, 1);
    assert.equal(status().state, 'incomplete');
    await assert.rejects(run(never), /interrupted/);
  }
});

test('coding: Pi interruption retains a verified final copy but requires offline inspection before reuse', async t => {
  const { run, status, pod } = fixture(t);
  const result = await run((_, dispatch) => async () => {
    await dispatch(write);
    return { state: 'interrupted' };
  });
  assert.equal(result.state, 'interrupted');
  assert.equal(pod.removed.length, 1);
  const { lastGood, state } = status();
  assert.equal(state, 'interrupted');
  assert.ok(lastGood?.kind === 'final' && lastGood.outcome === 'interrupted');
  assert.ok(lastGood.files.some(f => f.path === 'src/answer.py'));
  await assert.rejects(run(never), /interrupted/);
  assert.equal(pod.creates.length, 1);
});

test('coding: unexpected mutation of the read-only tree is never reported as a clean final point', async t => {
  const { run, status, files, pod } = fixture(t, 'read-only');
  await assert.rejects(run(() => async () => success, async (...args) => {
    const result = await pod.invoke(...args);
    if (args[0][2] === 'rm') writeFileSync(join(files, 'src/number'), 'unexpected');
    return result;
  }), /Read-only workspace changed/);
  assert.equal(status().state, 'incomplete');
  assert.equal(status().lastGood?.kind, 'baseline');
  assert.equal(readFileSync(join(files, 'src/number'), 'utf8'), 'unexpected');
});

test('coding: periodic checkpoint failure stops the tool stream before tests and preserves the last good copy', async t => {
  const { run, pod, status, files } = fixture(t);
  const baseline = status().lastGood!;
  await assert.rejects(run((_, dispatch) => async () => {
    await dispatch(write);
    await dispatch(suite);
    return success;
  }, async (...args) => {
    const result = await pod.invoke(...args);
    if (args[0][2] === 'exec' && JSON.parse(args[2]!).name === 'project_write') {
      t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
    }
    return result;
  }), /checkpoint incomplete/);
  assert.deepEqual(pod.requests, [{ name: 'probe', args: {} }, write]);
  assert.equal(pod.removed.length, 1);
  assert.equal(status().state, 'incomplete');
  assert.equal(status().lastGood?.id, baseline.id);
  assert.equal(readFileSync(join(files, 'src/answer.py'), 'utf8'), write.args.content);
  await assert.rejects(run(never), /interrupted/);
});
