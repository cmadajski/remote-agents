// Phase 2A only. No daemon imports this proof. No caller-supplied paths, tools or commands.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export type Podman = (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
const fullId = /^[0-9a-f]{64}$/;
const worker = readFileSync(new URL('../sandbox-worker.py', import.meta.url), 'utf8');
const python = '/usr/local/bin/python3';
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
  for (const dir of ['work', 'source/.git', 'sibling', 'hooks', '.config/containers']) {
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

  // Fedora's vendor mounts.conf otherwise supplies /run/secrets. Override it only
  // for this rootless invocation; retain the operator's existing local image store.
  put('.config/containers/mounts.conf', '');
  put('.config/containers/containers.conf', '[containers]\nlabel = true\n');
  put('auth.json', '{"auths":{}}');
  const runtime = `/run/user/${process.getuid!()}`;
  return {
    PATH: '/usr/bin', HOME: root, XDG_CONFIG_HOME: join(root, '.config'),
    XDG_DATA_HOME: join(userInfo().homedir, '.local/share'), XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`, REGISTRY_AUTH_FILE: join(root, 'auth.json'),
    CONTAINERS_CONF: join(root, '.config/containers/containers.conf'),
  };
}

function createArgs(root: string, image: string, step: Step, nonce: string) {
  const mode = step === 'write' ? 'rw' : 'ro';
  return [
    'create', '--pull=never', `--name=relay-2a-${nonce}`, `--label=dev.relay.probe=${nonce}`,
    '--userns=keep-id:uid=1000,gid=1000', '--user=1000:1000', '--passwd=false',
    '--network=none', '--no-hosts', '--pid=private', '--ipc=private', '--uts=private', '--cgroupns=private',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--security-opt=seccomp=/usr/share/containers/seccomp.json',
    '--systemd=false', '--sdnotify=ignore', '--http-proxy=false', '--unsetenv-all', '--no-healthcheck',
    '--log-driver=none', '--image-volume=ignore', '--read-only', '--read-only-tmpfs=false',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777,notmpcopyup',
    `--volume=${root}/work:/work:${mode},Z,bind,rprivate,noexec,nosuid,nodev`, '--workdir=/work',
    '--cpus=0.5', '--memory=128m', '--memory-swap=160m', '--pids-limit=32', '--ulimit=core=0:0',
    '--ulimit=fsize=1048576:1048576', `--timeout=${step === 'timeout' ? 2 : 15}`, '--restart=no',
    `--entrypoint=${python}`, image, '-I', '-B', '-S', '-c', worker, step, root,
    readlinkSync('/proc/self/ns/net'),
  ];
}

// The random label locates a possible orphan even when create's response was lost.
// Never start, kill or remove by name, prefix, label alone, or an unverified CLI response.
async function owned(call: (...args: string[]) => Promise<string>, nonce: string, image: string, id: string) {
  check(fullId.test(id), 'Expected one full container ID.');
  const identity = await call('container', 'inspect',
    '--format={{.ID}} {{.Name}} {{.Image}} {{index .Config.Labels "dev.relay.probe"}}', id);
  check(identity === `${id} relay-2a-${nonce} ${image} ${nonce}`, 'Container ownership mismatch.');
}

export async function sandboxProof(image: string, invoke: Podman, report: (message: string) => void, signal?: AbortSignal) {
  check(fullId.test(image), 'Supply the approved local Python image ID (64 lowercase hex digits).');
  const root = mkdtempSync('/tmp/relay-2a-');
  const socket = createServer(client => client.destroy());
  let safeToDelete = true;
  try {
    directory(root);
    const env = prepare(root);
    const call = (...args: string[]) => invoke(['--remote=false', `--hooks-dir=${root}/hooks`, ...args], env);
    const info = await call('info', '--format=json');
    let host;
    try { host = JSON.parse(info).host; } catch { throw new Error('Invalid Podman host information.'); }
    check(host?.security?.rootless === true && host.security.selinuxEnabled === true &&
      host.security.seccompEnabled === true && host.serviceIsRemote === false && host.cgroupVersion === 'v2' &&
      host.cgroupManager === 'systemd' && Array.isArray(host.cgroupControllers) &&
      ['cpu', 'memory', 'pids'].every(c => host.cgroupControllers.includes(c)),
      'Need local rootless Podman, SELinux, seccomp and delegated cgroup v2 controllers.');
    check(await call('image', 'inspect', '--format={{.ID}}', image) === image, 'Image ID mismatch.');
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
            check(await call('wait', id) === '137', 'Expected killed worker.');
          }
        }
      } finally {
        const id = await find();
        check(orphan ? id !== '' : created === undefined || id === created, 'Could not reconcile the created container.');
        if (id) {
          await owned(call, nonce, image, id);
          await call('rm', '--force', '--time=1', id);
          check(await find() === '', 'Container cleanup not confirmed.');
        }
        safeToDelete = true;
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
