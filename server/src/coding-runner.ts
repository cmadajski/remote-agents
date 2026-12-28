// Synthetic host proof only. No daemon entry point, socket service, arbitrary
// command or host implementation of a tool. The only bind is the leased tree.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { boundedText, parseRequest, type Dispatch, type Profile, type ToolRequest, type ToolResult } from './coding.ts';
import type { Outcome } from './domain.ts';
import { isRecord } from './jsonl.ts';
import { syncDirectory } from './project-files.ts';
import type { Lease } from './recovery.ts';
import type { Job, Worker } from './rpc.ts';
import { checkedPodman, isolation, probeImageId, python, type Podman } from './sandbox.ts';

export type CodingPi = (profile: Profile, dispatch: Dispatch) => Worker;
type Call = Awaited<ReturnType<typeof checkedPodman>>;
type Request = ToolRequest | { name: 'probe'; args: {} };
const image = probeImageId;
const failed: Outcome = { state: 'failed', message: 'Scoped tool run failed.' };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Coding runner verification failed.');
}

async function owned(call: Call, nonce: string, id: string, files: string, writable: boolean) {
  check(/^[a-f0-9]{64}$/.test(id));
  const identity = await call(['container', 'inspect',
    '--format={{.ID}} {{.Name}} {{.Image}} {{index .Config.Labels "dev.relay.coding"}}', id]);
  check(identity === `${id} relay-2d-${nonce} ${image} ${nonce}`);
  const mounts: unknown = JSON.parse(await call(['container', 'inspect', '--format={{json .Mounts}}', id]));
  check(Array.isArray(mounts));
  const binds = mounts.filter(m => !(m.Type === 'tmpfs' && m.Destination === '/tmp'));
  check(binds.length === 1 && binds[0].Type === 'bind' && binds[0].Source === files &&
    binds[0].Destination === '/work' && binds[0].RW === writable);
}

function response(request: Request, raw: string): ToolResult {
  check(Buffer.byteLength(raw) <= 128 * 1024);
  const result: unknown = JSON.parse(raw);
  check(isRecord(result) && Object.keys(result).length === 2 && typeof result.ok === 'boolean' && boundedText(result.text));
  const { ok, text } = result;
  if (!ok) check(text === 'rejected' || (request.name === 'project_test' && text === 'failed'));
  else if (request.name !== 'project_read') {
    check(text === ({ probe: 'ready', project_write: 'written', project_test: 'passed' })[request.name]);
  }
  return { ok, text };
}

// Only one container at a time. The durable marker is written before create
// and removed only after proving the exact container is gone, even on failure.
async function start(call: Call, lease: Lease, root: string, mode: 'ro' | 'rw' | 'test', signal: AbortSignal) {
  const nonce = randomUUID();
  const marker = join(lease.lock, 'container.json');
  const worker = readFileSync(new URL('../coding-worker.py', import.meta.url), 'utf8');
  const net = readlinkSync('/proc/self/ns/net');
  const create = ['create', `--name=relay-2d-${nonce}`, `--label=dev.relay.coding=${nonce}`,
    ...isolation(lease.files, mode === 'rw' ? 'rw' : 'ro', 90), image, '-I', '-B', '-S', '-c', 'import time; time.sleep(120)'];
  const find = () => call(['ps', '--all', '--no-trunc', `--filter=label=dev.relay.coding=${nonce}`, '--format={{.ID}}']);
  let created: string | undefined;
  async function remove() {
    const id = await find();
    check(id && (created === undefined || created === id));
    await owned(call, nonce, id, lease.files, mode === 'rw');
    await call(['rm', '--force', '--time=1', id]);
    check(await find() === '');
    unlinkSync(marker);
  }
  let removal: Promise<void> | undefined;
  const close = () => removal ??= remove();
  signal.throwIfAborted();
  writeFileSync(marker, JSON.stringify({ version: 1, nonce, image, mode, root }), { mode: 0o600, flag: 'wx', flush: true });
  syncDirectory(lease.lock);
  try {
    const id = created = await call(create);
    await owned(call, nonce, id, lease.files, mode === 'rw');
    signal.throwIfAborted();
    await call(['start', id]);
    async function exec(request: Request) {
      signal.throwIfAborted();
      const result = await call(['exec', '--interactive', id, python, '-I', '-B', '-S', '-c', worker, mode, net],
        JSON.stringify(request), signal);
      return response(request, result);
    }
    check((await exec({ name: 'probe', args: {} })).ok);
    return { exec, close };
  } catch (error) { await close(); throw error; }
}

export async function runTools(lease: Lease, profile: Profile, job: Job, invoke: Podman, pi: CodingPi, runId?: string) {
  const root = mkdtempSync('/tmp/relay-2d-');
  const marker = join(lease.lock, 'container.json');
  const stop = new AbortController();
  const signal = AbortSignal.any([job.signal, stop.signal, AbortSignal.timeout(75_000)]);
  let requireHistory = job.requireHistory || lease.followUp;
  let protectionFailed = false;
  let testStatus: 'not_run' | 'passed' | 'failed' = 'not_run';
  let outcome: Outcome = failed;
  try {
    signal.throwIfAborted();
    const call = await checkedPodman(root, invoke);
    const tools = await start(call, lease, root, profile === 'project-write' ? 'rw' : 'ro', signal);
    try {
      let accepting = true;
      let active: Promise<ToolResult> | undefined;
      let calls = 0;
      let toolFailed = false;
      async function perform(raw: unknown) {
        const request = parseRequest(profile, raw);
        if (request.name === 'project_test') {
          // Never execute project code in the editing container. It can spawn
          // children: use a fresh read-only bind and wait for verified removal.
          accepting = false;
          await tools.close();
          protectionFailed = true;
          lease.prepareTest();
          protectionFailed = false;
          const tests = await start(call, lease, root, 'test', signal);
          try {
            const result = await tests.exec(request);
            testStatus = result.ok ? 'passed' : 'failed';
            toolFailed = !result.ok;
            return result;
          } finally { await tests.close(); }
        }
        if (request.name === 'project_write') lease.prepareWrite(request.args.path, request.args.content);
        const result = await tools.exec(request);
        if (request.name === 'project_write' && result.ok) {
          protectionFailed = true;
          lease.periodic(request.args);
          protectionFailed = false;
        }
        if (!result.ok) toolFailed = true;
        return result;
      }
      const dispatch: Dispatch = raw => {
        if (!accepting || active || toolFailed || signal.aborted || ++calls > 32) {
          stop.abort();
          return Promise.reject(new Error('Tool unavailable.'));
        }
        active = perform(raw).catch(() => {
          stop.abort();
          throw new Error('Tool unavailable.');
        }).finally(() => { active = undefined; });
        return active;
      };
      try {
        signal.throwIfAborted();
        outcome = await pi(profile, dispatch)({ ...job, signal, requireHistory,
          running() { requireHistory = true; job.running(); },
        });
      } finally {
        accepting = false;
        if (active) { stop.abort(); await active; }
      }
      if (signal.aborted || toolFailed) outcome = failed;
    } finally { await tools.close(); }
  } catch { outcome = failed; } // never expose Podman diagnostics, arguments or results
  if (lstatSync(marker, { throwIfNoEntry: false })) throw new Error('Container cleanup uncertain. Offline inspection required.');
  rmSync(root, { recursive: true }); // only our temporary, private Podman configuration
  if (protectionFailed) throw new Error('Tool checkpoint incomplete. Offline inspection required.');
  if (job.signal.aborted) outcome = { state: 'cancelled' };
  lease.finish(outcome.state, requireHistory || outcome.state === 'succeeded', testStatus, runId);
  return outcome;
}
