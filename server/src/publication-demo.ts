// Optional mock-only adapter. Normal scratch/Pi and the 2E receipt demo do
// not construct this worker, load the registry, or register these actions.
import { setTimeout as pause } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { digest, publicationProject } from './config.ts';
import { ApiError, type Agent, type Launch } from './domain.ts';
import type { Confirmation, Proposal } from './publication.ts';
import type { Job, Worker as Run } from './rpc.ts';
import type { ProjectRegistry } from './projects.ts';
import { bounded, failureCode, perform } from './publication-actions.ts';
import type { Store } from './store.ts';

// No CLI flag or environment switch. Only a test that supplies a registry
// and a scripted run implementation in process can expose this second catalog.
export type ScriptedCoding = { registry: ProjectRegistry; run: (job: Job, runId: string) => ReturnType<Run> };
export const codingProject = {
  id: 'coding-demo', name: 'Answer · scripted Pi test', executionProfileIds: ['scripted-edit'],
  environments: [{ id: 'python-double', name: 'Python · simulated tests' }],
};

type Binding = { agentId: string; runId: string };
export type Task = Binding & (
  | { kind: 'turn'; first: boolean; cancelled: Int32Array }
  | { kind: 'status'; failed: boolean }
  | { kind: 'preview'; proposal: Proposal }
  | { kind: 'confirm'; confirmation: Confirmation; key: string; lookupOnly: boolean }
);

function failure(code: string) {
  switch (code) {
    case 'busy': return new ApiError(503, code, 'Fixture busy. Check status again shortly.');
    case 'invalid': return new ApiError(400, code, 'Use a non-sensitive, valid commit message.');
    case 'stale_publication': return new ApiError(409, code, 'Run or review changed. Refresh before deciding.');
    case 'publication_blocked': return new ApiError(409, code, 'Action unavailable. Refresh the local Git review.');
    case 'unconfirmed': return new ApiError(409, code, 'No confirmed receipt. Inspect status before another review.');
    default: return new ApiError(503, 'inspection_required', 'Fixture unavailable. Inspect the host before continuing.');
  }
}

function fingerprint(agentId: string, runId: string, action: string, message: string, revision: string) {
  return digest(JSON.stringify(['publication', agentId, runId, action, message, revision])).toString('hex');
}

export type PublicationDemo = Awaited<ReturnType<typeof openPublicationDemo>>;
export async function openPublicationDemo(root: string, store: Store, delay = 600, coding?: ScriptedCoding) {
  const project = coding ? codingProject : publicationProject;
  function accepts(spec: Launch | Agent) {
    return spec.projectId === project.id && spec.executionProfileId === project.executionProfileIds[0] &&
      spec.environmentId === project.environments[0]!.id && spec.modelId === 'mock/fixture';
  }
  const worker = coding ? null : new Worker(new URL('./publication-worker.ts', import.meta.url), {
    workerData: { root, fresh: store.list(1, 0).length === 0 },
    env: { PATH: '/usr/bin', LC_ALL: 'C' }, execArgv: [],
  });
  const ready = Promise.withResolvers<void>();
  // One single-use reviewed intention per agent, never a 2E receipt. Losing
  // this cache (including restart) requires a fresh, non-mutating preview.
  const issued = new Map<string, string>();
  const pending = new Map<string, PromiseWithResolvers<object> & { identity: string }>();
  let stopped = false;
  function stop() {
    stopped = true;
    ready.reject(failure('inspection_required'));
    for (const call of pending.values()) call.reject(failure('inspection_required'));
    pending.clear();
  }
  worker?.on('error', stop);
  worker?.on('exit', stop);
  worker?.on('message', message => {
    if (message.ready) return ready.resolve();
    const call = pending.get(message.agentId);
    if (!call) return;
    pending.delete(message.agentId);
    if (message.code) call.reject(failure(message.code));
    else call.resolve(message.value);
  });
  if (worker) await ready.promise;

  // At most one operation per agent, including during a disconnect. The
  // supervisor also rejects a new turn until this critical section ends.
  function send(task: Task, request?: string) {
    if (stopped) throw failure('inspection_required');
    const { agentId } = task;
    const identity = task.kind === 'confirm' ? `confirm:${task.key}` : JSON.stringify(task);
    const active = pending.get(agentId);
    if (active?.identity === identity) return active.promise;
    if (active || pending.size >= 8) throw failure('busy');
    if (task.kind === 'confirm' && !task.lookupOnly) {
      if (!request || issued.get(agentId) !== request) throw failure('stale_publication');
      store.reservePublication(task.key, request, agentId);
      issued.delete(agentId);
    }
    const call = Promise.withResolvers<object>();
    pending.set(agentId, { ...call, identity });
    if (worker) worker.postMessage(task);
    else queueMicrotask(() => {
      // In-process test only; no listener or general runner on this path.
      try {
        if (!coding || task.kind === 'turn') throw new Error();
        call.resolve(bounded(perform(coding.registry, project.id, 'project-write', task)));
      } catch (error) { call.reject(failure(failureCode(error))); }
      finally { pending.delete(agentId); }
    });
    return call.promise;
  }

  const run: Run = async job => {
    const agent = store.agent(job.id);
    if (!accepts(agent)) return { state: 'failed' };
    issued.delete(job.id);
    if (coding) return coding.run(job, agent.runId);
    job.running();
    // The worker may be waiting behind another agent's synchronous Git calls.
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    const cancel = () => Atomics.store(cancelled, 0, 1);
    job.signal.addEventListener('abort', cancel);
    try {
      await pause(delay, undefined, { signal: job.signal });
      await send({ kind: 'turn', agentId: job.id, runId: agent.runId, first: !store.hasSucceeded(job.id), cancelled });
    } catch {
      return job.signal.aborted ? { state: 'cancelled' } : { state: 'failed', message: 'Local fixture unavailable.' };
    } finally { job.signal.removeEventListener('abort', cancel); }
    // A stop racing a batch already in progress does not undo the captured files.
    if (job.signal.aborted) return { state: 'cancelled' };
    job.emit({ type: 'message.completed', payload: { role: 'assistant',
      text: 'Fixed greeting edits checkpointed. No model or project tests ran. Review before any local Git action.' } });
    return { state: 'succeeded' };
  };

  function current(agentId: string, runId?: string) {
    const agent = store.agent(agentId);
    if (!accepts(agent)) throw new ApiError(404, 'not_found', 'No publication fixture for this agent.');
    const failed = !!coding && agent.state === 'failed' && runId === undefined;
    if ((!failed && agent.state !== 'succeeded') || (runId !== undefined && agent.runId !== runId)) throw failure('stale_publication');
    return { agentId, runId: agent.runId, failed };
  }

  return {
    accepts, run, project, capability: coding ? 'coding_fixture' : 'publication_fixture',
    busy: (agentId: string) => pending.has(agentId),
    async close() {
      // A disconnected confirmation can outlive its socket. Drain already
      // dispatched work before releasing the exclusive SQLite owner lock.
      stopped = true;
      await Promise.allSettled(Array.from(pending.values(), call => call.promise));
      await worker?.terminate();
    },
    status: (id: string) => send({ kind: 'status', ...current(id) }),
    async preview(id: string, { runId, action, message }: Proposal & { runId: string }) {
      const binding = current(id, runId);
      issued.delete(id);
      const view = await send({ kind: 'preview', ...binding, proposal: { action, message } });
      if (!('revision' in view) || typeof view.revision !== 'string') throw failure('inspection_required');
      if (issued.size >= 64) issued.delete(issued.keys().next().value!);
      issued.set(id, fingerprint(id, runId, action, message, view.revision));
      return view;
    },
    confirm(agentId: string, key: string, { runId, action, message, revision }: Confirmation & { runId: string }) {
      const request = fingerprint(agentId, runId, action, message, revision);
      const prior = store.repeat(key, request);
      if (!prior) current(agentId, runId);
      else if (['queued', 'starting', 'running', 'cancel_requested'].includes(prior.state)) throw failure('busy');
      // A crash between reserving a key and recording its receipt is ambiguous.
      // Once reserved, the same key can ONLY read the original ledger entry.
      return send({ kind: 'confirm', agentId, runId, key, confirmation: { action, message, revision },
        lookupOnly: !!prior }, request);
    },
  };
}
