import { setTimeout as pause } from 'node:timers/promises';
import { digest, reviewProject, type Config } from './config.ts';
import { ApiError, type Agent, type Launch, type ReviewRequest } from './domain.ts';
import { buildReview } from './review.ts';
import type { Worker } from './rpc.ts';
import type { Store } from './store.ts';

export function demoEnabled({ backend }: Config) {
  return backend.adapter === 'mock' && backend.reviewFixture === true;
}

export function demoScope(spec: Agent | Launch) {
  return spec.projectId === reviewProject.id && spec.modelId === 'mock/fixture' &&
    reviewProject.executionProfileIds.includes(spec.executionProfileId) &&
    reviewProject.environments.some(env => env.id === spec.environmentId);
}

// No workspace, Git, container, child process or inference. Never hand this prompt to RPC.
export function simulate(delay = 600): Worker {
  return async job => {
    job.running();
    try { await pause(delay, undefined, { signal: job.signal }); }
    catch (error) {
      if (job.signal.aborted) return { state: 'cancelled' };
      throw error;
    }
    job.emit({ type: 'message.completed', payload: { role: 'assistant',
      text: 'Synthetic review ready. Changes, tests and checkpoints are examples; no code ran.' } });
    return { state: 'succeeded' };
  };
}

function stale(): never {
  throw new ApiError(409, 'stale_review', 'Changes or run changed. Refresh and review again.');
}

function current(store: Store, id: string, revision?: string, runId?: string) {
  const agent = store.agent(id);
  if (!demoScope(agent)) throw new ApiError(404, 'not_found', 'No review fixture for this agent.');
  if (agent.state !== 'succeeded') {
    if (revision !== undefined) stale();
    throw new ApiError(409, 'not_ready', 'Review requires a successful simulated run.');
  }
  const snapshot = buildReview(agent);
  if ((runId !== undefined && runId !== agent.runId) ||
      (revision !== undefined && revision !== snapshot.revision)) stale();
  return snapshot;
}

export function changes(store: Store, id: string, offset: number, revision?: string) {
  if (offset > 0 && !revision) throw new ApiError(400, 'invalid', 'Page requires a revision.');
  const snapshot = current(store, id, revision);
  if (offset > 0 && offset >= snapshot.totalFiles) throw new ApiError(400, 'invalid', 'Invalid page.');
  const files = snapshot.files.slice(offset, offset + 3);
  const end = offset + files.length;
  return { ...snapshot, files, offset, nextOffset: end < snapshot.totalFiles ? end : null,
    review: store.review(id, snapshot.revision) };
}

// The exclusively owned DB and immutable in-memory fixtures are the only sources of state.
// Keep validation through insert synchronous with respect to all follow-ups and other reviews.
export function decide(store: Store, agentId: string, key: string, body: ReviewRequest) {
  const { runId, revision, decision, commitMessage } = body;
  if (commitMessage.length > 1024 || /[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}]/u.test(commitMessage) ||
      (decision === 'approve' && !commitMessage.trim())) {
    throw new ApiError(400, 'invalid', 'Invalid proposed commit message.');
  }
  const request = digest(JSON.stringify(['review', agentId, runId, revision, decision, commitMessage])).toString('hex');
  if (store.repeat(key, request)) {
    // Even after a later run, replay only the original receipt. Never apply to new changes.
    const original = store.review(agentId, revision);
    if (!original) throw new Error('Review receipt missing.');
    return original;
  }
  const snapshot = current(store, agentId, revision, runId);
  if (store.review(agentId, revision)) throw new ApiError(409, 'already_reviewed', 'Decision already recorded. Refresh.');
  if (decision === 'approve' && !snapshot.canApprove) {
    throw new ApiError(409, 'approval_blocked', 'These changes cannot be approved.');
  }
  const receipt = { agentId, runId, revision, decision, commitMessage, recordedAt: new Date().toISOString() };
  store.recordReview(key, request, receipt);
  return receipt;
}
