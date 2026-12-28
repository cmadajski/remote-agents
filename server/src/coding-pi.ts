// Synthetic CLI integration only. The caller owns the isolated Pi home, approved
// executable, startFixture configuration and exclusive dispatch lease for this run.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { boundedText, type Dispatch, parseRequest, type Profile, toolNames, type ToolRequest } from './coding.ts';
import { privateDir, workerEnv } from './config.ts';
import { uuid } from './domain.ts';
import { isRecord, jsonLines } from './jsonl.ts';
import { fixtureModel } from './pi-fixture.ts';
import { directory } from './project-files.ts';
import { rpcProcess, type ToolBridge, type Worker } from './rpc.ts';

const maxFrame = 128 * 1024;
type Call = { id: string; request: ToolRequest };

function connect(child: ChildProcessWithoutNullStreams, profile: Profile, dispatch: Dispatch, fail: () => void): ToolBridge {
  // Node types describe an extra pipe as Readable | Writable, but it is duplex.
  const pipe = child.stdio[3] as Duplex;
  const seen = new Set<string>();
  let stopped = false;
  let tested = false;
  let partial = false;
  let start: (Call & { isError?: boolean }) | undefined;
  let call: Call | undefined;
  let pending = Promise.resolve();

  function close() {
    stopped = true;
    pipe.destroy();
    return pending;
  }
  function reject() {
    if (!stopped) fail();
  }
  function validate(id: unknown, request: unknown): Call {
    if (tested || typeof id !== 'string' || !/^[\w-]{1,256}$/.test(id) || seen.has(id)) throw new Error();
    return { id, request: parseRequest(profile, request) };
  }

  // stdout and fd 3 can arrive in either order. Require both the raw Pi
  // execution-start event and the extension's validated call, never dispatch
  // from stdout alone. In particular, don't accept schema-coerced arguments.
  function match() {
    if (!start || !call || start.isError !== undefined) return;
    if (!isDeepStrictEqual(start, call)) throw new Error();
    const active = start;
    seen.add(active.id);
    tested = active.request.name === 'project_test';
    pending = reply(active).catch(reject);
  }
  async function reply(active: Call & { isError?: boolean }) {
    const result = await dispatch(active.request);
    if (stopped) return;
    if (!isRecord(result) || Object.keys(result).length !== 2 || typeof result.ok !== 'boolean' ||
        !boundedText(result.text)) throw new Error();
    const frame = JSON.stringify({ type: 'result', id: active.id, ok: result.ok, text: result.text }) + '\n';
    if (Buffer.byteLength(frame) > maxFrame) throw new Error();
    active.isError = !result.ok;
    call = undefined;
    pipe.write(frame);
  }

  const read = jsonLines(record => {
    if (record.type !== 'call' || Object.keys(record).length !== 3) throw new Error();
    call = validate(record.id, record.request);
    match();
  }, maxFrame - 1);
  pipe.on('data', (chunk: Buffer) => {
    if (stopped) return;
    const lf = chunk.indexOf(10);
    if (call || (lf !== -1 && lf !== chunk.length - 1)) return reject();
    partial = lf === -1;
    try { read(chunk); } catch { reject(); }
  });
  pipe.on('error', reject);
  pipe.on('close', reject);
  child.once('exit', close);

  return {
    check(name, id, event) {
      if (!toolNames(profile).includes(name) || !/^[\w-]{1,256}$/.test(id)) throw new Error();
      if (stopped) return; // abort may still produce final tool events
      if (event.type === 'tool_execution_start') {
        if (start) throw new Error();
        start = validate(id, { name, args: event.args });
        match();
      } else {
        if (!start || start.id !== id || start.request.name !== name || start.isError === undefined ||
            start.isError !== event.isError) throw new Error();
        start = undefined;
      }
    },
    idle: () => !partial && !start && !call,
    close,
  };
}

export function codingPi(root: string, executable: string, fixtureDir: string, profile: Profile, dispatch: Dispatch): Worker {
  const tools = toolNames(profile).join(',');
  const [provider, model] = fixtureModel.split('/');
  return rpcProcess(job => {
    if (!uuid.test(job.id) || job.modelId !== fixtureModel || !isAbsolute(executable)) {
      throw new Error('Invalid synthetic Pi job.');
    }
    try {
      directory(root);
      directory(fixtureDir);
      const cwd = privateDir(join(root, 'empty'));
      if (readdirSync(cwd).length) throw new Error();
      const sessions = privateDir(join(privateDir(join(root, 'sessions')), job.id));
      return spawn(executable, [
        '--mode', 'rpc', '--offline', '--session-id', job.id, '--provider', provider!, '--model', model!,
        '--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files',
        '--no-prompt-templates', '--no-themes', '--no-builtin-tools', '--tools', tools,
        '--extension', fileURLToPath(new URL('../coding-tool.mjs', import.meta.url)),
      ], {
        cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { ...workerEnv(root), PI_CODING_AGENT_DIR: fixtureDir, PI_CODING_AGENT_SESSION_DIR: sessions,
          RELAY_CODING_PROFILE: profile },
      });
    } catch {
      throw new Error('Could not prepare synthetic Pi worker.');
    }
  }, (child, _job, fail) => connect(child, profile, dispatch, fail));
}
