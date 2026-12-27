// An in-memory Podman double. These tests check the host policy and lifecycle,
// not whether a kernel or a particular Podman build enforces the requested flags.
import assert from 'node:assert/strict';
import { existsSync, linkSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { probeImageId as image, sandboxProof, type Podman } from '../src/sandbox.ts';

const host = { security: { rootless: true, selinuxEnabled: true, seccompEnabled: true }, serviceIsRemote: false,
  cgroupManager: 'systemd', cgroupVersion: 'v2', cgroupControllers: ['cpu', 'memory', 'pids'] };

function fixture() {
  let id = '';
  let nonce = '';
  let step = '';
  let running = false;
  const state = { root: '', creates: [] as string[][], removed: [] as string[], killed: [] as string[],
    started: [] as string[], lostCreate: false, failStart: false, wrongOwner: false };
  const invoke: Podman = async (argv, env) => {
    const root = env.HOME!;
    state.root ||= root;
    assert.match(root, /^\/tmp\/relay-2a-[A-Za-z0-9]{6}$/);
    assert.equal(root, state.root);
    assert.deepEqual(argv.slice(0, 2), ['--remote=false', `--hooks-dir=${root}/hooks`]);
    const args = argv.slice(2);
    switch (args[0]) {
      case 'info':
        assert.deepEqual(Object.keys(env).sort(), ['CONTAINERS_CONF', 'DBUS_SESSION_BUS_ADDRESS', 'HOME', 'PATH',
          'REGISTRY_AUTH_FILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR']);
        assert.equal(readFileSync(`${root}/.config/containers/mounts.conf`, 'utf8'), '');
        assert.equal(readFileSync(env.REGISTRY_AUTH_FILE!, 'utf8'), '{"auths":{}}');
        return JSON.stringify({ host });
      case 'image':
        assert.deepEqual(args, ['image', 'inspect', '--format={{.ID}}', image]);
        return image;
      case 'create':
        assert.equal(id, '', 'previous container still exists');
        state.creates.push(args);
        step = args.at(-3)!;
        nonce = args.find(arg => arg.startsWith('--name='))!.slice('--name=relay-2a-'.length);
        assert.ok(args.includes(`--label=dev.relay.probe=${nonce}`));
        id = String(state.creates.length).repeat(64);
        if (state.lostCreate) throw new Error('lost create response');
        return id;
      case 'ps':
        assert.deepEqual(args, ['ps', '--all', '--no-trunc', `--filter=label=dev.relay.probe=${nonce}`, '--format={{.ID}}']);
        return id;
      case 'container':
        if (args[2] === '--format={{.State.Running}}') {
          assert.equal(step, 'orphan');
          assert.equal(args.at(-1), id);
          return String(running);
        }
        if (args[2] === '--format={{json .State}}') {
          assert.deepEqual(args, ['container', 'inspect', '--format={{json .State}}', id]);
          return JSON.stringify({ Status: 'exited', Running: running, OOMKilled: false, Error: '', ExitCode: step === 'timeout' ? -1 : 137,
            StartedAt: '2026-12-27T16:22:07.165150446-05:00', FinishedAt: step === 'timeout'
              ? '2026-12-27T16:22:09.211706772-05:00' : '2026-12-27T16:22:07.310000000-05:00' });
        }
        assert.deepEqual(args, ['container', 'inspect',
          '--format={{.ID}} {{.Name}} {{.Image}} {{index .Config.Labels "dev.relay.probe"}}', id]);
        return `${id} relay-2a-${nonce} ${image} ${state.wrongOwner ? 'foreign' : nonce}`;
      case 'start':
        assert.equal(args.at(-1), id);
        state.started.push(step);
        running = true;
        if (state.failStart) throw new Error('start failed');
        if (args.includes('--attach')) {
          running = false;
          if (step === 'write') writeFileSync(`${root}/work/result`, '42', { flag: 'wx' });
          return `ok ${step}`;
        }
        return id;
      case 'exec':
        assert.ok(running);
        assert.deepEqual(args.slice(1, -1), [id, '/usr/local/bin/python3', '-I', '-B', '-S', '-c']);
        assert.match(args.at(-1)!, /\/tmp\/ready/);
        return '';
      case 'kill':
        assert.ok(running);
        assert.deepEqual(args, ['kill', '--signal=KILL', id]);
        state.killed.push(step);
        running = false;
        return id;
      case 'wait':
        assert.equal(args[1], id);
        assert.equal(running, step === 'timeout');
        running = false;
        return step === 'timeout' ? '-1' : '137';
      case 'rm':
        assert.deepEqual(args, ['rm', '--force', '--time=1', id]);
        if (step === 'orphan') assert.ok(running);
        state.removed.push(id);
        running = false;
        id = '';
        return '';
      default: throw new Error('Unexpected command.');
    }
  };
  return { invoke, state };
}

const quiet = () => {};

test('sandbox: opt-in requires the pinned local image ID and supported host, no fallback', async () => {
  const unexpected = async () => assert.fail('should not invoke Podman');
  for (const invalid of ['', '--privileged', 'python:latest', 'a'.repeat(64), image.slice(1), image + '\n']) {
    await assert.rejects(sandboxProof(invalid, unexpected, quiet), /image ID/);
  }
  for (const change of [{ security: { ...host.security, rootless: false } }, { serviceIsRemote: true },
    { security: { ...host.security, selinuxEnabled: false } }, { cgroupControllers: ['pids'] }]) {
    await assert.rejects(sandboxProof(image, async () => JSON.stringify({ host: { ...host, ...change } }), quiet), /rootless/);
  }
  await assert.rejects(sandboxProof(image, async args => args[2] === 'info' ? JSON.stringify({ host }) : 'b'.repeat(64), quiet),
    /Image ID mismatch/);
});

test('sandbox: read first, one disposable write, recreate, cancel, time out and reconcile an orphan', async () => {
  const { invoke, state } = fixture();
  await sandboxProof(image, invoke, quiet);
  assert.deepEqual(state.started, ['read', 'write', 'reopen', 'cancel', 'timeout', 'orphan']);
  assert.deepEqual(state.killed, ['cancel']);
  assert.equal(new Set(state.removed).size, 6);
  assert.ok(!existsSync(state.root));
  for (const [i, args] of state.creates.entries()) {
    const flags = args.slice(1, args.indexOf(image));
    for (const flag of ['--pull=never', '--userns=keep-id:uid=1000,gid=1000', '--user=1000:1000', '--network=none',
      '--pid=private', '--ipc=private', '--cgroupns=private', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--http-proxy=false', '--unsetenv-all', '--no-healthcheck', '--image-volume=ignore', '--read-only',
      '--read-only-tmpfs=false', '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777,notmpcopyup',
      '--security-opt=seccomp=/usr/share/containers/seccomp.json', '--cpus=0.5', '--memory=128m',
      '--memory-swap=160m', '--pids-limit=32',
      '--ulimit=fsize=1048576:1048576', `--timeout=${i === 4 ? 2 : 15}`, '--entrypoint=/usr/local/bin/python3']) {
      assert.ok(flags.includes(flag), flag);
    }
    assert.deepEqual(flags.filter(f => /^--(volume|mount|device|privileged|env|secret|network=host)/.test(f)),
      [`--volume=${state.root}/work:/work:${i === 1 ? 'rw' : 'ro'},Z,bind,rprivate,noexec,nosuid,nodev`]);
    assert.ok(!flags.some(f => /unconfined|label=disable/.test(f)));
    assert.deepEqual(args.slice(-9, -4), [image, '-I', '-B', '-S', '-c']);
    assert.equal(args.at(-4), readFileSync(new URL('../sandbox-worker.py', import.meta.url), 'utf8'));
  }
});

test('sandbox: a timeout needs a matching non-OOM exit near the deadline, not just wait -1', async () => {
  for (const change of [{ Running: true }, { Status: 'stopping' }, { OOMKilled: true }, { Error: 'failure' }, { ExitCode: 137 },
    { FinishedAt: '2026-12-27T16:22:07.5-05:00' }, { FinishedAt: '2026-12-27T16:22:22-05:00' }]) {
    const { invoke, state } = fixture();
    await assert.rejects(sandboxProof(image, async (args, env) => {
      const value = await invoke(args, env);
      if (state.started.at(-1) === 'timeout' && args.includes('--format={{json .State}}')) {
        return JSON.stringify({ ...JSON.parse(value), ...change });
      }
      return value;
    }, quiet), /worker exit/i);
    assert.equal(state.started.at(-1), 'timeout');
    assert.equal(state.removed.length, 5);
    assert.ok(!existsSync(state.root));
  }
});

test('sandbox: failed start or lost create response only cleans up the matching ID, no write or retry', async () => {
  for (const fault of ['lostCreate', 'failStart'] as const) {
    const { invoke, state } = fixture();
    state[fault] = true;
    await assert.rejects(sandboxProof(image, invoke, quiet), /lost create|start failed/);
    assert.equal(state.creates.length, 1);
    assert.deepEqual(state.removed, ['1'.repeat(64)]);
    assert.ok(!existsSync(state.root));
  }
});

test('sandbox: interrupted create is reconciled without starting or issuing the next operation', async () => {
  const { invoke, state } = fixture();
  const stop = new AbortController();
  await assert.rejects(sandboxProof(image, async (args, env) => {
    const result = await invoke(args, env);
    if (args[2] === 'create') stop.abort();
    return result;
  }, quiet, stop.signal), { name: 'AbortError' });
  assert.deepEqual(state.started, []);
  assert.deepEqual(state.removed, ['1'.repeat(64)]);
  assert.ok(!existsSync(state.root));
});

test('sandbox: foreign ownership blocks start and removal and retains fixture for inspection', async t => {
  const { invoke, state } = fixture();
  state.wrongOwner = true;
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  await assert.rejects(sandboxProof(image, invoke, quiet), /ownership mismatch/);
  assert.deepEqual(state.started, []);
  assert.deepEqual(state.removed, []);
  assert.ok(existsSync(state.root));
});

test('sandbox: reject traversal links, hard links, shared Git state and redirected mounts before relabel', async () => {
  for (const kind of ['symlink', 'hardlink', 'git', 'directory']) {
    const { invoke, state } = fixture();
    await assert.rejects(sandboxProof(image, invoke, message => {
      if (message !== 'passed read') return;
      const work = `${state.root}/work`;
      if (kind === 'directory') {
        rmSync(work, { recursive: true });
        symlinkSync(`${state.root}/source`, work);
      } else if (kind === 'git') writeFileSync(`${work}/.git`, 'gitdir: ../source/.git');
      else {
        unlinkSync(`${work}/number`);
        if (kind === 'symlink') symlinkSync('../source/number', `${work}/number`);
        else linkSync(`${state.root}/source/number`, `${work}/number`);
      }
    }), /Unsafe|Unexpected workspace/);
    assert.equal(state.creates.length, 1);
    assert.ok(!existsSync(state.root));
  }
});
