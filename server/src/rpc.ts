import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type Config, workerEnv } from './config.ts';
import type { Activity, Outcome } from './domain.ts';
import { isRecord, jsonLines } from './jsonl.ts';
import { workspace } from './workspace.ts';

export interface Job {
  id: string;
  modelId: string;
  prompt: string;
  requireHistory: boolean;
  signal: AbortSignal;
  running: () => void;
  emit: (event: Activity) => void;
}
export type Worker = (job: Job) => Promise<Outcome>;

function launch(config: Config, job: Job, mockDelay: number, fixtureDir?: string) {
  const { backend, root } = config;
  const ws = workspace(root, job.id);
  const slash = job.modelId.indexOf('/');
  const provider = job.modelId.slice(0, slash);
  const model = job.modelId.slice(slash + 1);
  const command = backend.adapter === 'mock' ? process.execPath : backend.executable;
  const args = backend.adapter === 'mock' ? [
    fileURLToPath(new URL('../../shared/fixtures/mock-pi.mjs', import.meta.url)), job.id, model, String(mockDelay),
  ] : [
    '--mode', 'rpc', '--offline', '--agent-dir', fixtureDir ?? ws.config,
    '--session-dir', ws.sessions, '--session-id', job.id, '--provider', provider, '--model', model,
    '--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files',
    '--no-prompt-templates', '--no-themes', '--no-builtin-tools', '--tools', 'fixture_read',
    '--extension', fileURLToPath(new URL('../fixture-tool.mjs', import.meta.url)),
  ];
  return spawn(command, args, {
    cwd: ws.cwd, detached: true, stdio: 'pipe',
    env: workerEnv(root),
  });
}

// One process at a time per agent. Reopen the same Pi session on an explicit follow-up.
export function rpcWorker(config: Config, mockDelay = 600, fixtureDir?: string): Worker {
  return rpcProcess(job => {
    if (!config.models.includes(job.modelId)) throw new Error('Model is no longer allowed.');
    return launch(config, job, mockDelay, fixtureDir);
  });
}

// Only synthetic workers attach a bridge. Neither scratch nor the coding
// bridge accepts extension UI; only the injected confirmation test opts in.
export interface ToolBridge {
  check(name: string, id: string, event: Record<string, unknown>): void;
  request?(event: Record<string, unknown>): void;
  idle(): boolean;
  close(): Promise<void>;
}

export function rpcProcess(
  start: (job: Job) => ChildProcessWithoutNullStreams,
  connect?: (child: ChildProcessWithoutNullStreams, job: Job, fail: () => void) => ToolBridge,
): Worker {
  return async job => {
    const child = start(job);
    return new Promise<Outcome>(resolve => {
      let outcome: Outcome | undefined;
      let prompted = false;
      let accepted = false;
      let settled: boolean | undefined;
      let lastStop: string | undefined;
      let outputBytes = 0;
      let records = 0;
      let delta = '';
      let flushTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let cancelTimer: NodeJS.Timeout | undefined;
      const startup = setTimeout(() => fail('Agent did not accept the prompt.'), 30_000);
      const deadline = setTimeout(() => fail('Run time limit exceeded.'), 15 * 60_000);

      const bridge = connect?.(child, job, () => fail('Private tool channel failed.'));
      function kill() {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      function finish(result: Outcome) {
        if (outcome) return;
        outcome = result;
        void bridge?.close();
        clearTimeout(flushTimer);
        child.stdin.end(); // RPC orderly shutdown; allow Pi to flush its session before another run
        killTimer = setTimeout(kill, 3000);
      }
      function fail(message: string) { finish({ state: 'failed', message }); }
      function cancel() {
        if (outcome) return;
        if (!prompted) return finish({ state: 'cancelled' });
        child.stdin.write('{"type":"abort","id":"stop"}\n');
        void bridge?.close();
        cancelTimer = setTimeout(() => { finish({ state: 'cancelled' }); kill(); }, 3000);
      }
      function emit(event: Activity) {
        const size = Buffer.byteLength(JSON.stringify(event));
        outputBytes += size;
        if (outputBytes > 1024 * 1024 || ++records > 4096 || size > 65536) {
          return fail('Output limit exceeded.');
        }
        job.emit(event);
      }
      function flush() {
        clearTimeout(flushTimer);
        flushTimer = undefined;
        if (delta && !outcome) emit({ type: 'message.delta', payload: { text: delta } });
        delta = '';
      }
      function checkSettled() {
        if (!accepted || settled === undefined) return;
        if (settled || lastStop === 'aborted') finish({ state: 'cancelled' });
        else if (bridge && !bridge.idle()) fail('Incomplete tool call.');
        else if (lastStop === 'stop') finish({ state: 'succeeded' });
        else fail('Pi did not finish a successful assistant response.');
      }
      function response(record: Record<string, unknown>) {
        const { id, data, command, success } = record;
        if (id === 'stop' && command === 'abort' && job.signal.aborted) return;
        if (success !== true || !isRecord(data)) return fail('Pi rejected an RPC command.');
        if (id === 'state' && command === 'get_state' && !prompted) {
          const model = data.model;
          if (data.sessionId !== job.id || !isRecord(model) || `${model.provider}/${model.id}` !== job.modelId) {
            return fail('Pi session or model mismatch.');
          }
          // --session-id creates a new file if the old one was removed. Don't silently
          // send a paid follow-up without the context of a previous successful task.
          if (job.requireHistory && !(typeof data.messageCount === 'number' && data.messageCount > 0)) {
            return fail('Pi session history is missing. Check the host backup.');
          }
          prompted = true;
          child.stdin.write(JSON.stringify({ type: 'prompt', id: 'task', message: job.prompt }) + '\n');
        } else if (id === 'task' && command === 'prompt' && prompted && !accepted) {
          if (data.disposition !== 'started') return fail('Prompt did not start a run.');
          accepted = true;
          clearTimeout(startup);
          if (!job.signal.aborted) job.running();
          checkSettled();
        } else fail('Unexpected RPC response.');
      }
      const parse = jsonLines(record => {
        if (outcome) return;
        if (record.type === 'response') return response(record);
        if (record.type === 'extension_ui_request' || record.type === 'extension_error') {
          if (record.type === 'extension_ui_request' && bridge?.request && accepted &&
              settled === undefined && !job.signal.aborted) return bridge.request(record);
          return fail('Unsupported Pi extension interaction.');
        }
        if (!prompted) return;
        switch (record.type) {
          case 'message_update': {
            const event = record.assistantMessageEvent;
            if (!isRecord(event)) throw new Error();
            if (event.type !== 'text_delta') break; // never relay thinking, tool arguments, usage internals
            if (typeof event.delta !== 'string') throw new Error();
            delta += event.delta;
            if (delta.length >= 2048) flush();
            else flushTimer ??= setTimeout(flush, 75);
            break;
          }
          case 'message_end': {
            const msg = record.message;
            if (!isRecord(msg)) throw new Error();
            if (msg.role !== 'assistant') break;
            if (!Array.isArray(msg.content) || typeof msg.stopReason !== 'string') throw new Error();
            lastStop = msg.stopReason;
            const text = msg.content.filter(isRecord).filter(c => c.type === 'text' && typeof c.text === 'string')
              .map(c => c.text).join('');
            flush();
            if (!outcome) emit({ type: 'message.completed', payload: { role: 'assistant', text } });
            break;
          }
          case 'tool_execution_start':
          case 'tool_execution_end': {
            const { toolName: name, toolCallId, isError } = record;
            if (typeof name !== 'string' || typeof toolCallId !== 'string' || toolCallId.length > 256) throw new Error();
            if (bridge) bridge.check(name, toolCallId, record);
            else if (name !== 'fixture_read') throw new Error();
            if (record.type === 'tool_execution_start') emit({ type: 'tool.started', payload: { name, toolCallId } });
            else if (typeof isError === 'boolean') emit({
              type: 'tool.finished', payload: { name, toolCallId, status: isError ? 'error' : 'success' },
            });
            else throw new Error();
            break;
          }
          case 'agent_settled':
            if (typeof record.aborted !== 'boolean' || settled !== undefined) throw new Error();
            settled = record.aborted;
            checkSettled();
        }
      });
      child.stdout.on('data', (chunk: Buffer) => {
        if (outcome) return;
        try { parse(chunk); } catch { fail('Invalid Pi RPC output.'); }
      });
      // Drain diagnostics separately. Never reflect provider errors, credentials or raw RPC to callers.
      child.stderr.on('error', () => fail('Pi diagnostics closed.'));
      child.stderr.resume();
      child.on('error', () => fail('Pi process unavailable.'));
      child.stdin.on('error', () => fail('Pi input closed.'));
      child.stdout.on('error', () => fail('Pi output closed.'));
      child.on('close', async () => {
        job.signal.removeEventListener('abort', cancel);
        for (const timer of [killTimer, deadline, cancelTimer, startup, flushTimer]) clearTimeout(timer);
        // Pi stopping does not imply that a dispatched writer has stopped.
        if (bridge) await bridge.close();
        resolve(outcome ?? { state: 'interrupted', message: 'Pi exited before settling.' });
      });
      job.signal.addEventListener('abort', cancel, { once: true });
      if (job.signal.aborted) cancel();
      else child.stdin.write('{"type":"get_state","id":"state"}\n');
    });
  };
}
