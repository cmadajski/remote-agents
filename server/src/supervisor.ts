import { digest, project, type Config } from './config.ts';
import { ApiError, type Agent, type Launch, type Outcome } from './domain.ts';
import type { Worker } from './rpc.ts';
import type { Store } from './store.ts';

export class Supervisor {
  private queue = new Map<string, { modelId: string; prompt: string }>();
  private active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private closing = false;
  private store: Store;
  private config: Config;
  private worker: Worker;

  constructor(store: Store, config: Config, worker: Worker) {
    this.store = store;
    this.config = config;
    this.worker = worker;
  }

  submit(key: string, spec: Launch, existing?: Agent) {
    // Fixed field order and strict API input validation make this independent of JSON key order.
    const { projectId, modelId, executionProfileId, prompt } = spec;
    const request = digest(JSON.stringify([existing?.id, projectId, modelId, executionProfileId, prompt])).toString('hex');
    const previous = this.store.repeat(key, request);
    if (previous) return previous;
    if (this.closing || this.queue.size >= 16) throw new ApiError(503, 'busy', 'Host is busy.');
    if (projectId !== project.id || !project.executionProfileIds.includes(executionProfileId) ||
        !this.config.models.includes(modelId)) {
      throw new ApiError(403, 'not_allowed', 'Project, profile or model not allowed.');
    }
    if (existing && !['succeeded', 'failed', 'cancelled'].includes(existing.state)) {
      throw new ApiError(409, 'not_ready', 'Cannot follow up in this state.');
    }
    const agent = this.store.enqueue(key, request, spec, existing?.id);
    this.queue.set(agent.id, { modelId, prompt });
    this.drain();
    return agent;
  }

  private drain() {
    while (!this.closing && this.active.size < this.config.concurrency && this.queue.size) {
      const [id, task] = this.queue.entries().next().value!;
      this.queue.delete(id);
      this.store.progress(id, 'starting');
      const controller = new AbortController();
      const done = this.worker({
        id, ...task, signal: controller.signal,
        requireHistory: this.config.backend.adapter === 'pi' && this.store.hasSucceeded(id),
        running: () => this.store.progress(id, 'running'), emit: event => this.store.record(id, event),
      }).catch((): Outcome => ({ state: 'failed', message: 'Could not prepare worker.' })).then(result => {
        this.active.delete(id);
        this.store.settle(id, this.closing ? { state: 'interrupted', message: 'Host stopped.' } : result);
        this.drain();
      });
      this.active.set(id, { controller, done });
    }
  }

  cancel(id: string) {
    const active = this.active.get(id);
    if (this.queue.delete(id)) this.store.settle(id, { state: 'cancelled' });
    else if (active && !active.controller.signal.aborted) {
      this.store.progress(id, 'cancel_requested');
      active.controller.abort();
    }
    return this.store.agent(id);
  }

  async shutdown() {
    this.closing = true;
    for (const id of this.queue.keys()) this.store.settle(id, { state: 'interrupted', message: 'Host stopped.' });
    this.queue.clear();
    const workers = Array.from(this.active.values());
    for (const worker of workers) worker.controller.abort();
    await Promise.all(workers.map(w => w.done));
  }
}
