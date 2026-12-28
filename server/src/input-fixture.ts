// Test injection only. A fresh process may ask exactly once, inside the
// fixed, argument-free synthetic tool. No Pi UI text or RPC ID on the wire.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { digest, inputProject } from './config.ts';
import { ApiError, uuid, type InputAnswer, type Launch } from './domain.ts';
import { fixtureModel } from './pi-fixture.ts';
import { rpcProcess, type Job, type ToolBridge, type Worker } from './rpc.ts';
import type { Store } from './store.ts';

export interface ScriptedInput {
  start: (job: Job) => ChildProcessWithoutNullStreams;
  timeoutMs?: number;
}

interface Pending {
  requestId: string;
  runId: string;
  answer: (key: string, request: string, decision: InputAnswer['decision']) => void;
}

function stale() { return new ApiError(409, 'stale_input', 'No matching live request. Check the timeline.'); }

export function inputFixture(store: Store, script: ScriptedInput) {
  const timeout = script.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) throw new Error('Invalid input deadline.');
  const pending = new Map<string, Pending>();
  function accepts(spec: Launch) {
    return spec.projectId === inputProject.id && spec.executionProfileId === inputProject.executionProfileIds[0] &&
      spec.environmentId === undefined && spec.modelId === 'mock/fixture';
  }

  const run: Worker = async job => {
    const { id, signal } = job;
    const { runId } = store.agent(id);
    let expired = false;
    const worker = rpcProcess(script.start, (child, _job, fail): ToolBridge => {
      let toolId: string | undefined;
      let phase: 'initial' | 'started' | 'pending' | 'answered' | 'done' = 'initial';
      let timer: NodeJS.Timeout | undefined;
      let closed = false;
      function revoke() {
        clearTimeout(timer);
        pending.delete(id);
      }
      function stop() {
        closed = true;
        revoke();
      }
      child.once('exit', stop); // do not wait for buffered stdout or 'close'
      const live = () => !closed && !signal.aborted && child.stdin.writable &&
        child.exitCode === null && child.signalCode === null;
      return {
        check(name, callId, event) {
          if (name !== 'station_preview' || !/^call_[a-zA-Z0-9_-]{1,80}$/.test(callId)) throw new Error();
          if (event.type === 'tool_execution_start') {
            if (phase !== 'initial' || !isDeepStrictEqual(event.args, {})) throw new Error();
            toolId = callId;
            phase = 'started';
          } else {
            if (toolId !== callId) throw new Error();
            if (phase === 'answered' && event.isError === false) phase = 'done';
            else if (!signal.aborted) throw new Error(); // abort can also end a pending tool
          }
        },
        request(event) {
          const rpcId = event.id;
          if (!live() || phase !== 'started' || typeof rpcId !== 'string' || !uuid.test(rpcId) ||
              !isDeepStrictEqual(event, { type: 'extension_ui_request', id: rpcId, method: 'confirm',
                title: 'Relay fixture', message: 'Show the synthetic station name?' })) throw new Error();
          phase = 'pending';
          const requestId = randomUUID();
          const deadline = Date.now() + timeout;
          const until = performance.now() + timeout;
          const late = () => Date.now() >= deadline || performance.now() >= until;
          function reply(answer: { confirmed: boolean } | { cancelled: true }) {
            child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: rpcId, ...answer }) + '\n');
          }
          function expire() {
            if (closed || phase !== 'pending') return;
            const canReply = live();
            stop();
            try {
              store.record(id, { type: 'input.resolved', payload: { requestId, resolution: 'expired' } });
              expired = true;
              if (canReply) reply({ cancelled: true });
            } catch { /* Settlement closes any unrecorded request. */ }
            fail();
          }
          const answer: Pending['answer'] = (key, request, decision) => {
            if (!live()) throw stale();
            if (late()) { expire(); throw stale(); }
            // Consume first, then atomically persist the key and decision before
            // the one possible write. Even an ambiguous commit error stops Pi.
            revoke();
            try {
              store.answerInput(id, key, request, requestId, decision);
              if (!live() || late()) return fail();
              phase = 'answered';
              reply({ confirmed: decision === 'approve' });
            } catch {
              fail();
              throw new ApiError(503, 'unconfirmed', 'Check the timeline before continuing.');
            }
          };
          store.record(id, { type: 'input.requested', payload: {
            requestId, action: 'preview_station', expiresAt: new Date(deadline).toISOString(),
          } });
          timer = setTimeout(expire, timeout);
          pending.set(id, { requestId, runId, answer });
        },
        idle: () => phase === 'done',
        async close() { stop(); },
      };
    });
    // The API prompt stays in history. Never interpret it as a Pi command.
    const result = await worker({ ...job, prompt: 'Preview the synthetic station.', modelId: fixtureModel,
      requireHistory: store.hasSucceeded(id) });
    return expired ? { state: 'failed', message: 'Confirmation timed out.' } : result;
  };

  function answer(id: string, requestId: string, key: string, { runId, decision }: InputAnswer) {
    const request = digest(JSON.stringify(['input', id, runId, requestId, decision])).toString('hex');
    if (store.repeat(key, request)) return;
    const agent = store.agent(id);
    const current = pending.get(id);
    if (agent.state !== 'running' || agent.runId !== runId || current?.runId !== runId ||
        current.requestId !== requestId) throw stale();
    current.answer(key, request, decision);
  }
  return { project: inputProject, capability: 'input_fixture', accepts, run, answer };
}
