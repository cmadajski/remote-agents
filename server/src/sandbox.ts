// Synthetic sandbox proofs only. Shared 2A/2D host checks and isolation flags.
// No daemon imports these proofs. Never forward model input into Podman argv.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export type Podman = (args: string[], env: NodeJS.ProcessEnv, input?: string, signal?: AbortSignal) => Promise<string>;
// docker.io/library/python:3.13-slim, linux/amd64. See docs/sandbox-probe.md for the manifest.
export const probeImageId = '1aa6f25f1b9e3956c73e545a3d8077d93cde4396a8455a7fb29e46842bd3ca13';
const fullId = /^[0-9a-f]{64}$/;
const worker = readFileSync(new URL('../sandbox-worker.py', import.meta.url), 'utf8');
export const python = '/usr/local/bin/python3';
const deadlineSeconds = 2;
const steps = ['read', 'write', 'reopen', 'cancel', 'timeout', 'orphan'] as const;
type Step = typeof steps[number];

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function directory(path: string) {
  const stat = lstatSync(path);
  check(stat.isDirectory() && stat.uid === process.getuid!() && !(stat.mode & 0o077) && realpathSync(path) === path,
    'Unsafe probe directory.');
}

// Only check quiescent, flat, synthetic files under our private mkdtemp. In particular,
// don't let Podman's recursive :Z relabel a hard-linked file outside the fixture.
function verify(root: string, written: boolean) {
  directory(root);
  const work = join(root, 'work');
  directory(work);
  check(readdirSync(work).length === (written ? 2 : 1), 'Unexpected workspace contents.');
  const expected = { 'source/number': '21', 'source/.git/HEAD': 'fixture', 'sibling/private': 'other',
    secret: 'dummy', 'work/number': '21', ...(written ? { 'work/result': '42' } : {}) };
  for (const [name, text] of Object.entries(expected)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!() && stat.size === text.length &&
      readFileSync(path, 'utf8') === text, 'Unsafe or changed probe file.');
  }
}

function prepare(root: string) {
  for (const dir of ['work', 'source/.git', 'sibling']) {
    mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
  }
  function put(name: string, text: string) {
    writeFileSync(join(root, name), text, { flag: 'wx', mode: 0o600 });
  }
  put('source/number', '21');
  put('source/.git/HEAD', 'fixture');
  put('sibling/private', 'other');
  put('secret', 'dummy');
  copyFileSync(join(root, 'source/number'), join(root, 'work/number'));
}

export async function checkedPodman(root: string, invoke: Podman) {
  directory(root);
  mkdirSync(join(root, 'hooks'), { mode: 0o700 });
  mkdirSync(join(root, '.config/containers'), { recursive: true, mode: 0o700 });
  function put(name: string, text: string) {
    writeFileSync(join(root, name), text, { flag: 'wx', mode: 0o600 });
  }
  // Fedora's vendor mounts.conf otherwise supplies /run/secrets. Override it only
  // for this rootless invocation; retain the operator's existing local image store.
  put('.config/containers/mounts.conf', '');
  put('.config/containers/containers.conf', '[containers]\nlabel = true\n');
  put('auth.json', '{"auths":{}}');
  const runtime = `/run/user/${process.getuid!()}`;
  const env = {
    PATH: '/usr/bin', HOME: root, XDG_CONFIG_HOME: join(root, '.config'),
    XDG_DATA_HOME: join(userInfo().homedir, '.local/share'), XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`, REGISTRY_AUTH_FILE: join(root, 'auth.json'),
    CONTAINERS_CONF: join(root, '.config/containers/containers.conf'),
  };
  const call = (args: string[], input?: string, signal?: AbortSignal) =>
    invoke(['--remote=false', `--hooks-dir=${root}/hooks`, ...args], env, input, signal);
  const info = await call(['info', '--format=json']);
  let host;
  try { host = JSON.parse(info).host; } catch { throw new Error('Invalid Podman host information.'); }
  check(host?.security?.rootless === true && host.security.selinuxEnabled === true &&
    host.security.seccompEnabled === true && host.serviceIsRemote === false && host.cgroupVersion === 'v2' &&
    host.cgroupManager === 'systemd' && Array.isArray(host.cgroupControllers) &&
    ['cpu', 'memory', 'pids'].every(c => host.cgroupControllers.includes(c)),
    'Need local rootless Podman, SELinux, seccomp and delegated cgroup v2 controllers.');
  check(await call(['image', 'inspect', '--format={{.ID}}', probeImageId]) === probeImageId, 'Image ID mismatch.');
  return call;
}

export function isolation(files: string, mode: 'ro' | 'rw', timeout: number) {
  check(/^\/[A-Za-z0-9_./-]+$/.test(files), 'Invalid bind source.');
  return [
    '--pull=never',
    '--userns=keep-id:uid=1000,gid=1000', '--user=1000:1000', '--passwd=false',
    '--network=none', '--no-hosts', '--pid=private', '--ipc=private', '--uts=private', '--cgroupns=private',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--security-opt=seccomp=/usr/share/containers/seccomp.json',
    '--systemd=false', '--sdnotify=ignore', '--http-proxy=false', '--unsetenv-all', '--no-healthcheck',
    '--log-driver=none', '--image-volume=ignore', '--read-only', '--read-only-tmpfs=false',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777,notmpcopyup',
    `--volume=${files}:/work:${mode},Z,bind,rprivate,noexec,nosuid,nodev`, '--workdir=/work',
    '--cpus=0.5', '--memory=128m', '--memory-swap=160m', '--pids-limit=32', '--ulimit=core=0:0',
    '--ulimit=fsize=1048576:1048576', `--timeout=${timeout}`, '--restart=no', `--entrypoint=${python}`,
  ];
}

function createArgs(root: string, image: string, step: Step, nonce: string) {
  return [
    'create', `--name=relay-2a-${nonce}`, `--label=dev.relay.probe=${nonce}`,
    ...isolation(join(root, 'work'), step === 'write' ? 'rw' : 'ro', step === 'timeout' ? deadlineSeconds : 15),
    image, '-I', '-B', '-S', '-c', worker, step, root,
    readlinkSync('/proc/self/ns/net'),
  ];
}

type Call = (...args: string[]) => Promise<string>;

// Podman 6.2.1/conmon 2.2.1 reports -1 on deadline expiry, not the explicit
// SIGKILL's 137. Never accept a wait result alone as evidence of enforcement.
async function verifyExit(call: Call, id: string, step: 'cancel' | 'timeout') {
  const code = await call('wait', id);
  const raw = await call('container', 'inspect', '--format={{json .State}}', id);
  let state;
  try { state = JSON.parse(raw); } catch { throw new Error('Invalid worker state.'); }
  check(state?.Status === 'exited' && state.Running === false && state.OOMKilled === false && state.Error === '' &&
    (code === '137' || (step === 'timeout' && code === '-1')) && state.ExitCode === Number(code),
    'Unexpected worker exit.');
  const elapsed = Date.parse(state.FinishedAt) - Date.parse(state.StartedAt);
  const deadline = deadlineSeconds * 1000;
  check(step === 'timeout' ? elapsed >= deadline - 500 && elapsed <= deadline + 2000 : elapsed >= 0 && elapsed < 5000,
    'Worker exit outside expected time window.');
}

// The random label locates a possible orphan even when create's response was lost.
// Never start, kill or remove by name, prefix, label alone, or an unverified CLI response.
async function owned(call: Call, nonce: string, image: string, id: string) {
  check(fullId.test(id), 'Expected one full container ID.');
  const identity = await call('container', 'inspect',
    '--format={{.ID}} {{.Name}} {{.Image}} {{index .Config.Labels "dev.relay.probe"}}', id);
  check(identity === `${id} relay-2a-${nonce} ${image} ${nonce}`, 'Container ownership mismatch.');
}

export async function sandboxProof(image: string, invoke: Podman, report: (message: string) => void, signal?: AbortSignal) {
  check(image === probeImageId, 'Supply the pinned local Python image ID from docs/sandbox-probe.md.');
  const root = mkdtempSync('/tmp/relay-2a-');
  const socket = createServer(client => client.destroy());
  let safeToDelete = true;
  try {
    directory(root);
    prepare(root);
    const checked = await checkedPodman(root, invoke);
    const call = (...args: string[]) => checked(args);
    socket.listen(join(root, 'host.sock'));
    await once(socket, 'listening');

    for (const step of steps) {
      signal?.throwIfAborted();
      const nonce = randomUUID();
      report(`${step}: ${root} relay-2a-${nonce}`);
      verify(root, step !== 'read' && step !== 'write');
      const args = createArgs(root, image, step, nonce);
      const find = () => call('ps', '--all', '--no-trunc', `--filter=label=dev.relay.probe=${nonce}`, '--format={{.ID}}');
      let created: string | undefined;
      let orphan = false;
      safeToDelete = false;
      try {
        const id = await call(...args);
        created = id;
        await owned(call, nonce, image, id);
        signal?.throwIfAborted();
        if (step === 'read' || step === 'write' || step === 'reopen') {
          check(await call('start', '--attach', id) === `ok ${step}`, 'Missing worker confirmation.');
        } else {
          await call('start', id);
          // Wait for the worker's checks, not just a PID. This second fixed command
          // runs in the same container, never in the host's Python interpreter.
          await call('exec', id, python, '-I', '-B', '-S', '-c',
            'import os,time\nwhile not os.path.exists("/tmp/ready"): time.sleep(0.02)');
          if (step === 'orphan') {
            created = undefined; // simulate loss of the running container handle
            orphan = true;
          } else {
            if (step === 'cancel') await call('kill', '--signal=KILL', id);
            await verifyExit(call, id, step);
          }
        }
      } finally {
        const id = await find();
        check(orphan ? id !== '' : created === undefined || id === created, 'Could not reconcile the created container.');
        let foundRunning = false;
        if (id) {
          await owned(call, nonce, image, id);
          if (orphan) foundRunning = await call('container', 'inspect', '--format={{.State.Running}}', id) === 'true';
          await call('rm', '--force', '--time=1', id);
          check(await find() === '', 'Container cleanup not confirmed.');
        }
        safeToDelete = true;
        check(!orphan || foundRunning, 'Orphan was not running at reconciliation.');
      }
      signal?.throwIfAborted();
      verify(root, step !== 'read');
      report(`passed ${step}`);
    }
  } finally {
    if (socket.listening) await new Promise<void>(resolve => socket.close(() => resolve()));
    if (safeToDelete) rmSync(root, { recursive: true });
    else report(`Cleanup uncertain. Inspect the reported container before removing ${root}.`);
  }
}
