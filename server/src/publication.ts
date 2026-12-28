// Phase 2F trusted host plumbing for disposable registries only. The 2G
// fixture calls it from a dedicated thread, never from Pi or a working tree.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { uuid } from './domain.ts';
import {
  baseFiles, commitSnapshot, fixtureTip, importBundle, pushFixture, verifyBare, verifyBranch, verifyCommit,
  TransportUncertain, type Base, type Commit,
} from './git-base.ts';
import { directory, readPrivate, syncDirectory, type TreeFile } from './project-files.ts';
import { type PublicationGuard, type Target, withPublicationLock } from './recovery.ts';
import { compareFiles, type ReviewEntry } from './review.ts';

export type Proposal = {
  action: 'keep_working' | 'commit_only' | 'commit_and_push' | 'push_existing';
  message: string;
};
export type Confirmation = Proposal & { revision: string };
// Set by trusted adapters, never selected by a review request.
export type PublicationScope = { runId: string; profile: 'fixture-batch' | 'project-write' };
type Workspace = Target & { base: Base };
type Destination = { id: string; branch: string; expectedTip: string | null };
type Receipt = {
  agentId: string; projectId: string; revision: string; action: Proposal['action']; checkpoint: string;
  branch: string; localTip: string; destination: Destination | null; recordedAt: string;
  status: 'kept' | 'local_only' | 'remote_unknown' | 'pushed';
};
type Entry = { key: string; request: string; receipt: Receipt; commit: Commit | null };
const maxLedger = 512 << 10;
const maxActions = 64;
const maxOutgoing = 32; // also bounded by the number of retained final checkpoints
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
const create = { flag: 'wx', mode: 0o600, flush: true };

// Seeding is a separate operator action, never part of confirming a push. The
// same approved bundle must still be present. Never adopt a caller's remote.
export function createDestination(repo: string, base: Base, bundle: Buffer) {
  verifyBare(directory(repo), base);
  verifyBranch(repo, base.branch, base.commit);
  const project = directory(dirname(repo));
  const path = join(project, 'destination.git');
  mkdirSync(path, { mode: 0o700 });
  importBundle(path, base, bundle);
  const id = randomUUID();
  writeFileSync(join(path, 'fixture-id'), id, create);
  syncDirectory(path);
  writeFileSync(join(project, 'destination-id'), id, create);
  syncDirectory(project);
  return id;
}

function remote(target: Workspace): Destination {
  const project = directory(dirname(target.repo));
  const repo = directory(join(project, 'destination.git'));
  const id = readPrivate(join(project, 'destination-id')).toString();
  if (!uuid.test(id) || readPrivate(join(repo, 'fixture-id')).toString() !== id) {
    throw new Error('Fixture destination identity changed.');
  }
  const expectedTip = fixtureTip(repo, target.base, target.record.agentId);
  return { id, branch: target.record.branch, expectedTip };
}

// A versioned, bounded per-workspace ledger, outside files/. The writer lock
// spans both publications (local commit and remote acknowledgement). A crash
// or storage error leaves the lock, not permission to resume the operation.
function ledger(target: Target) {
  const path = join(target.dir, 'publication.json');
  if (exists(join(target.dir, 'publication.pending'))) throw new Error('Incomplete publication ledger.');
  const entries: Entry[] = [];
  let tip = target.record.baseCommit;
  if (exists(path)) {
    const data = JSON.parse(readPrivate(path, maxLedger).toString());
    if (data.version !== 1 || !Array.isArray(data.entries) || data.entries.length > maxActions ||
        data.digest !== digest([target.record, data.entries])) throw new Error('Invalid publication ledger.');
    for (const entry of data.entries as Entry[]) {
      const { commit, receipt } = entry;
      if (commit && commit.parent !== tip) throw new Error('Broken publication lineage.');
      if (commit) tip = commit.id;
      if (receipt.localTip !== tip || receipt.agentId !== target.record.agentId ||
          receipt.projectId !== target.record.projectId || receipt.branch !== target.record.branch) {
        throw new Error('Invalid publication binding.');
      }
      entries.push(entry);
    }
  }
  return { entries, tip };
}

export function publishedTip(target: Target) { return ledger(target).tip; }

function persist(target: Target, entries: Entry[]) {
  const pending = join(target.dir, 'publication.pending');
  const bytes = Buffer.from(JSON.stringify({ version: 1, entries, digest: digest([target.record, entries]) }));
  if (bytes.length > maxLedger) throw new Error('Publication ledger full.');
  writeFileSync(pending, bytes, create);
  if (!readPrivate(pending, maxLedger).equals(bytes)) throw new Error('Publication write failed.');
  renameSync(pending, join(target.dir, 'publication.json'));
  syncDirectory(target.dir);
}

// Deliberately conservative fixture rules, not a production secret scanner.
// Inspect full changed blobs, both old and new, before returning any preview.
const sensitive = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|AKIA)[a-z0-9_]+|\b(?:password|secret|token|api[_-]?key)\s*[:=]|RELAY_TEST_SECRET/i;
function validateMessage(message: string) {
  if (typeof message !== 'string' || !message.trim() || message.length > 1024 ||
      /[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}]/u.test(message) || sensitive.test(message)) {
    throw new Error('Invalid or sensitive commit message.');
  }
}

function intent(input: Proposal, confirm: boolean): Proposal {
  const fields = confirm ? ['action', 'message', 'revision'] : ['action', 'message'];
  if (!input || Object.keys(input).length !== fields.length || !fields.every(name => Object.hasOwn(input, name))) {
    throw new Error('Invalid publication fields.');
  }
  const { action, message } = input;
  if (action === 'commit_only' || action === 'commit_and_push') validateMessage(message);
  else if ((action !== 'push_existing' && action !== 'keep_working') || message !== '') {
    throw new Error('Invalid publication action.');
  }
  return { action, message };
}

function entries(files: TreeFile[]): ReviewEntry[] {
  return files.map(({ path, mode, data }) => ({ path, mode: mode === 0o700 ? '100755' : '100644', data }));
}

function reviewedDelta(before: TreeFile[], after: TreeFile[]) {
  const result = compareFiles({ before: entries(before), after: entries(after), excluded: [] });
  if (result.excluded.length || result.files.some(f => f.binary || f.truncated)) {
    throw new Error('Incomplete or excluded publication diff.');
  }
  const changed = new Set(result.files.map(f => f.path));
  for (const { path, data } of [...before, ...after]) {
    if (!changed.has(path)) continue;
    if (/(^|\/)\.(github|gitlab|gitlab-ci\.yml|gitignore|gitattributes|gitmodules)(\/|$)/i.test(path) ||
        sensitive.test(path) || sensitive.test(data.toString('utf8'))) {
      throw new Error('Sensitive or automation-related change blocked.');
    }
  }
  return result;
}

function local(target: Workspace, log: ReturnType<typeof ledger>) {
  const { repo, base, record } = target;
  if (fixtureTip(directory(repo), base, record.agentId) !== log.tip) throw new Error('Changed local Git branch.');
  const commits: Commit[] = [];
  for (const { commit } of log.entries) {
    if (!commit) continue;
    verifyCommit(repo, base, commit);
    commits.push(commit);
  }
  return commits;
}

// Never infer consent from an arbitrary fast-forwardable ref. The only
// acceptable outcomes of a previous ambiguous attempt are its two endpoints.
function observed(target: Workspace, log: ReturnType<typeof ledger>) {
  const destination = remote(target);
  const previous = log.entries.findLast(e => e.receipt.destination !== null)?.receipt;
  const old = previous?.destination?.expectedTip ?? null;
  const unchanged = destination.expectedTip === old && previous?.status !== 'pushed';
  const delivered = destination.expectedTip === previous?.localTip && previous?.status !== 'local_only';
  if ((previous && previous.destination?.id !== destination.id) || (!unchanged && !delivered)) {
    throw new Error('Unexpected fixture destination or remote tip.');
  }
  return destination;
}

// Reconcile by reading both sides, without creating a commit or sending data.
export function publicationStatus(target: Workspace) {
  return withPublicationLock(target, () => {
    const log = ledger(target);
    local(target, log);
    const base = { branch: target.record.branch, localTip: log.tip };
    const project = dirname(target.repo);
    if (!log.entries.some(e => e.receipt.destination) && !exists(join(project, 'destination-id')) &&
        !exists(join(project, 'destination.git'))) {
      return { ...base, remoteTip: null, status: 'local_only' } as const;
    }
    try {
      const { expectedTip: remoteTip } = observed(target, log);
      return { ...base, remoteTip, status: remoteTip === log.tip ? 'pushed' : 'local_only' } as const;
    } catch { return { ...base, status: 'remote_unknown' } as const; }
  });
}

function finalSnapshot(guard: PublicationGuard, scope?: PublicationScope, failed = false) {
  const { point, files } = guard.current();
  if (point.kind !== 'final' || point.outcome !== (failed ? 'failed' : 'succeeded')) {
    throw new Error('Successful final checkpoint required.');
  }
  if (point.runId !== scope?.runId || (scope && (!uuid.test(scope.runId) ||
      scope.profile !== (point.workspace.profile ?? 'fixture-batch')))) throw new Error('Stale publication review.');
  return { point, files };
}

// A verified failed coding run may be inspected, never used for an action.
export function publicationDetails(target: Workspace, scope: PublicationScope, failed = false) {
  return withPublicationLock(target, guard => {
    const log = ledger(target);
    const { record } = target;
    local(target, log);
    const { point, files } = finalSnapshot(guard, scope, failed);
    if (point.excluded.length || (failed && !record.profile)) throw new Error('Publication unavailable.');
    const tests = point.tests ?? 'not_run';
    const changes = reviewedDelta(baseFiles(target.repo, log.tip), files);
    let remoteTip = null;
    let status = 'remote_unknown';
    try {
      remoteTip = observed(target, log).expectedTip;
      status = remoteTip === log.tip ? 'pushed' : 'local_only';
    } catch { /* local commit is independent of delivery */ }
    const actions: Proposal['action'][] = [];
    if (!failed && log.entries.length < maxActions) {
      actions.push('keep_working');
      if (!record.profile || (record.profile === 'project-write' && tests === 'passed')) {
        if (changes.files.length) {
          actions.push('commit_only');
          if (status !== 'remote_unknown') actions.push('commit_and_push');
        } else if (log.tip !== record.baseCommit && status === 'local_only') actions.push('push_existing');
      }
    }
    const last = log.entries.at(-1)?.receipt;
    return {
      agentId: record.agentId, projectId: record.projectId, base: record.baseCommit, branch: record.branch,
      localTip: log.tip, remoteTip, status, checkpoint: point.id, timestamp: point.timestamp,
      tests, changes, actions,
      suggestedMessage: changes.files.length ? (record.profile ? 'Add the example answer' : 'Update the example greeting') : '',
      lastReceipt: last?.checkpoint === point.id ? { ...last, runId: scope.runId, synthetic: true } : null,
    };
  });
}

function prepare(target: Workspace, log: ReturnType<typeof ledger>, guard: PublicationGuard, proposal: Proposal, scope?: PublicationScope) {
  if (log.entries.length >= maxActions) throw new Error('Publication ledger full.');
  const { record, repo } = target;
  const { action } = proposal;
  const commits = local(target, log);
  const { point, files } = finalSnapshot(guard, scope);
  const pushing = action === 'commit_and_push' || action === 'push_existing';
  const destination = pushing ? observed(target, log) : null;
  const tip = log.tip;
  const tests = point.tests ?? 'not_run';
  const proposed = action === 'commit_only' || action === 'commit_and_push';
  const outgoing = [];
  let changes = null;
  if (action !== 'keep_working') {
    if (point.excluded.length || record.profile === 'read-only' || (record.profile && tests !== 'passed')) {
      throw new Error('Publication requires complete coverage and an eligible tested workspace.');
    }
    const current = reviewedDelta(baseFiles(repo, tip), files);
    if (proposed) {
      if (!current.files.length) throw new Error('No changes to commit.');
      changes = current;
    } else if (current.files.length) throw new Error('Uncommitted changes; review them separately.');
  }
  if (destination) {
    const offset = destination.expectedTip === null ? 0 : commits.findIndex(c => c.id === destination.expectedTip) + 1;
    if (destination.expectedTip && !offset) throw new Error('Remote is outside reviewed history.');
    if (commits.length - offset + Number(proposed) > maxOutgoing) throw new Error('Too many outgoing commits.');
    // Inspect every intermediate tree and message, not just the final net diff.
    for (const commit of commits.slice(offset)) {
      validateMessage(commit.message);
      outgoing.push({ ...commit, changes: reviewedDelta(baseFiles(repo, commit.parent), baseFiles(repo, commit.id)) });
    }
    if (!outgoing.length && !proposed) throw new Error('No outgoing commits.');
  }
  const view = {
    projectId: record.projectId, agentId: record.agentId, branch: record.branch, base: record.baseCommit, tip,
    profile: record.profile ?? 'fixture-batch', checkpoint: point.id, timestamp: point.timestamp,
    tests, destination, ...proposal, outgoing, changes,
  };
  const revision = digest(['relay-local-publication-v1', record, target.base, log.entries.length, view]);
  return { view: { ...view, revision }, files };
}

export function reviewPublication(target: Workspace, input: Proposal, scope?: PublicationScope) {
  const proposal = intent(input, false);
  return withPublicationLock(target, guard => prepare(target, ledger(target), guard, proposal, scope).view);
}

export function confirmPublication(target: Workspace, key: string, input: Confirmation, scope?: PublicationScope, lookupOnly = false): Receipt {
  const proposal = intent(input, true);
  const { revision } = input;
  if (typeof key !== 'string' || !uuid.test(key) || key !== key.toLowerCase() ||
      typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw new Error('Invalid publication key or revision.');
  const request = digest(scope ? [proposal, revision, scope.runId] : [proposal, revision]);
  return withPublicationLock(target, guard => {
    const log = ledger(target);
    const prior = log.entries.find(e => e.key === key);
    if (prior) {
      if (prior.request !== request) throw new Error('Publication key conflict.');
      return prior.receipt; // even after a later run, never repeat a Git action
    }
    if (lookupOnly) throw new Error('No confirmed publication receipt.');
    const { view, files } = prepare(target, log, guard, proposal, scope);
    if (view.revision !== revision) throw new Error('Stale publication review.');
    const { repo, base } = target;
    const { projectId, agentId, branch, checkpoint, action, destination } = view;
    guard.begin();
    const commit = view.changes ? commitSnapshot(repo, base, agentId, view.tip, files, view.message, view.timestamp) : null;
    const localTip = commit?.id ?? view.tip;
    const receipt: Receipt = { projectId, agentId, action, branch, revision, checkpoint, localTip, destination,
      status: destination ? 'remote_unknown' : action === 'keep_working' ? 'kept' : 'local_only',
      recordedAt: new Date().toISOString() };
    log.entries.push({ key, request, receipt, commit });
    persist(target, log.entries); // durable local identity before *any* transport
    if (destination) {
      // A transport exit code is not a receipt. Re-read the exact approved
      // repository and branch, including after rejection or a lost reply.
      try {
        const before = remote(target);
        if (before.id === destination.id && before.expectedTip === destination.expectedTip) {
          pushFixture(repo, base, agentId, localTip, before.expectedTip);
        }
      } catch (error) {
        if (error instanceof TransportUncertain) throw error; // leave writer and unknown receipt intact
        // Otherwise reconcile below; never resend.
      }
      try {
        const after = observed(target, log);
        receipt.status = after.expectedTip === localTip ? 'pushed' : 'local_only';
      } catch { /* remain remote_unknown */ }
      persist(target, log.entries);
    }
    return receipt;
  });
}
