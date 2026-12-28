// Host-only, bounded synthetic recovery proof. Only `files` may ever be mounted.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import type { Profile } from './coding.ts';
import { uuid, type Terminal } from './domain.ts';
import { checkPath, ignoredPaths, limits } from './git-base.ts';
import {
  byPath, directory, inspectTree, readPrivate, readTreeFile, syncDirectory, type TreeFile, writeTree,
} from './project-files.ts';

type Workspace = { version: number; projectId: string; agentId: string; baseCommit: string; branch: string; profile?: Profile; image?: string };
export type Target = { dir: string; repo: string; record: Workspace };
type Exclusion = { path: string; reason: 'secret-name' | 'generated' | 'ignored' };
type Coverage = { files: ReturnType<typeof describe>; excluded: Exclusion[]; deleted: string[] };
type Event = { kind: 'baseline' | 'periodic' } | { kind: 'final'; outcome: Terminal; requireHistory?: boolean; tests?: TestStatus; runId?: string };
type TestStatus = 'passed' | 'failed' | 'not_run';
type Manifest = Coverage & Event & { version: 1; workspace: Workspace; sequence: number; timestamp: string };
type Point = Manifest & { id: string };
type RecoveryState = 'ready' | 'full' | 'interrupted' | 'incomplete' | 'damaged' | 'missing' | 'changed' | 'unsafe' | 'git-unavailable';

const maxPoints = 32;
const maxHeader = 3 << 20;
const maxSnapshot = maxHeader + limits.total;
const snapshotId = /^(\d{4})-([a-f0-9]{64})$/;
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const exists = (path: string) => !!fs.lstatSync(path, { throwIfNoEntry: false });

function requireSpace(path: string) {
  const { bavail, bsize } = fs.statfsSync(path);
  if (bavail * bsize < maxSnapshot + (16 << 20)) throw new Error('Insufficient free space for recovery.');
}

function describe(files: TreeFile[]) {
  return files.map(({ path, mode, data }) => ({ path, mode, size: data.length, sha256: sha256(data) }));
}

function secretName(path: string) {
  return path.split('/').some(name => /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.ssh|\.aws|id_(?:rsa|ed25519)|credentials(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/is.test(name));
}

function generated(path: string) {
  return /(^|\/)(node_modules|build|dist|\.cache|\.venv|__pycache__|\.gradle)(\/|$)|\.pyc$/i.test(path);
}

function capture({ dir, repo }: Target, tracked: Set<string>) {
  const root = join(dir, 'files');
  const entries = inspectTree(root);
  const added = entries.filter(e => !tracked.has(e.path)).map(e => e.path);
  const ignored = ignoredPaths(repo, root, added);
  const files: TreeFile[] = [];
  const excluded: Exclusion[] = [];
  const missing = new Set(tracked);
  for (const { path, mode } of entries) {
    if (secretName(path)) {
      if (tracked.has(path)) throw new Error('Cannot protect a secret-named base file.');
      excluded.push({ path, reason: 'secret-name' });
    } else if (!tracked.has(path) && generated(path)) {
      excluded.push({ path, reason: 'generated' });
    } else if (ignored.has(path)) {
      excluded.push({ path, reason: 'ignored' });
    } else {
      files.push({ path, mode, data: readTreeFile(root, path) });
      missing.delete(path);
    }
  }
  return { files, coverage: { files: describe(files), excluded, deleted: [...missing].sort() } };
}

// One immutable envelope: JSON line followed by raw file bytes in manifest order.
// The ID binds the entire header and payload, including identity and exclusions.
function readPoint(target: Target, id: string, pending = false) {
  const match = typeof id === 'string' && snapshotId.exec(id);
  if (!match) throw new Error('Invalid checkpoint ID.');
  const store = directory(join(target.dir, 'checkpoints'));
  const data = readPrivate(join(store, pending ? 'pending' : id), maxSnapshot);
  const end = data.indexOf(10) + 1;
  if (!end || end > maxHeader || sha256(data) !== match[2]) throw new Error('Checkpoint integrity failure.');
  const header: Manifest = JSON.parse(data.toString('utf8', 0, end));
  if (header.version !== 1 || JSON.stringify(header.workspace) !== JSON.stringify(target.record) ||
      typeof header.timestamp !== 'string' || !Number.isFinite(Date.parse(header.timestamp)) ||
      header.sequence !== Number(match[1]) || header.sequence < 1 || header.sequence > maxPoints ||
      (header.sequence === 1) !== (header.kind === 'baseline') || !['baseline', 'periodic', 'final'].includes(header.kind) ||
      (header.kind === 'final' && (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(header.outcome) ||
        (header.requireHistory !== undefined && typeof header.requireHistory !== 'boolean') ||
        (header.tests !== undefined && !['passed', 'failed', 'not_run'].includes(header.tests)) ||
        (header.runId !== undefined && (typeof header.runId !== 'string' || !uuid.test(header.runId))))) ||
      !Array.isArray(header.files) || !Array.isArray(header.excluded) || !Array.isArray(header.deleted) ||
      header.files.length + header.excluded.length > limits.files || header.deleted.length > limits.files) {
    throw new Error('Invalid checkpoint manifest or workspace binding.');
  }
  for (const path of header.deleted) checkPath(path);
  for (const { path, reason } of header.excluded) {
    checkPath(path);
    if (!['secret-name', 'generated', 'ignored'].includes(reason)) throw new Error('Invalid checkpoint exclusion.');
  }
  let offset = end;
  const files: TreeFile[] = [];
  for (const { path, mode, size, sha256: digest } of header.files) {
    checkPath(path);
    if (secretName(path) || Buffer.from(path).toString() !== path || (files.length && files.at(-1)!.path >= path) ||
        ![0o600, 0o700].includes(mode) || !Number.isSafeInteger(size) || size < 0 || size > limits.file) {
      throw new Error('Unsafe checkpoint entry.');
    }
    const bytes = data.subarray(offset, offset + size);
    if (bytes.length !== size || sha256(bytes) !== digest) throw new Error('Invalid checkpoint contents.');
    files.push({ path, mode, data: bytes });
    offset += size;
  }
  if (offset !== data.length || offset - end > limits.total) throw new Error('Invalid checkpoint length.');
  return { point: { ...header, id }, files };
}

function save(target: Target, sequence: number, event: Event, snapshot: ReturnType<typeof capture>) {
  const store = directory(join(target.dir, 'checkpoints'));
  requireSpace(store);
  const header: Manifest = { version: 1, workspace: target.record, sequence, timestamp: new Date().toISOString(),
    ...event, ...snapshot.coverage };
  const data = Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), ...snapshot.files.map(f => f.data)]);
  const id = `${String(sequence).padStart(4, '0')}-${sha256(data)}`;
  const pending = join(store, 'pending');
  const options = { flag: 'wx', mode: 0o600, flush: true };
  fs.writeFileSync(pending, data, options);
  readPoint(target, id, true); // re-open and verify the actual staged bytes before publication
  if (exists(join(store, id))) throw new Error('Checkpoint already exists.');
  fs.renameSync(pending, join(store, id));
  syncDirectory(store);
  // Detect even a missing tail on reopen. A crash between these publications
  // leaves the writer marker and an independently restorable verified point.
  fs.writeFileSync(join(store, 'head.pending'), id, options);
  fs.renameSync(join(store, 'head.pending'), join(store, 'head'));
  syncDirectory(store);
}

export function establishBaseline(target: Target, base: TreeFile[]) {
  fs.mkdirSync(join(target.dir, 'checkpoints'), { mode: 0o700 });
  const snapshot = capture(target, new Set(base.map(f => f.path)));
  const { files, excluded, deleted } = snapshot.coverage;
  if (excluded.length || deleted.length || JSON.stringify(files) !== JSON.stringify(describe(base.sort(byPath)))) {
    throw new Error('Workspace does not match the committed base.');
  }
  save(target, 1, { kind: 'baseline' }, snapshot);
}

// Verify each point independently: a damaged or unfinished tail must not hide
// an earlier good copy. Never promote pending data or infer a retry is safe.
function history(target: Target) {
  const store = join(target.dir, 'checkpoints');
  const points: Point[] = [];
  let names: string[];
  try { names = fs.readdirSync(directory(store)).sort(); }
  catch { return { points, lastGood: undefined, damaged: true, pending: false }; }
  const pending = names.includes('pending') || names.includes('head.pending');
  const ids = names.filter(name => !['head', 'pending', 'head.pending'].includes(name));
  let damaged = !ids.length || ids.length > maxPoints;
  for (const id of ids.slice(0, maxPoints)) {
    try {
      const { point } = readPoint(target, id);
      if (point.sequence !== points.length + 1) damaged = true;
      points.push(point);
    } catch { damaged = true; }
  }
  const lastGood = points.at(-1);
  try {
    if (readPrivate(join(store, 'head')).toString() !== lastGood?.id) damaged = true;
  } catch { damaged = true; }
  return { points, lastGood, damaged, pending };
}

function trackedFiles(points: Point[]) { return new Set(points[0]!.files.map(f => f.path)); }

function checkCurrent(target: Target, log: ReturnType<typeof history>) {
  const last = log.lastGood;
  if (log.damaged || !last) return 'damaged';
  if (log.pending || last.kind === 'periodic') return 'incomplete';
  if (last.kind === 'final' && last.outcome === 'interrupted') return 'interrupted';
  if (!exists(join(target.dir, 'files'))) return 'missing';
  const { files, excluded, deleted } = last;
  const { coverage } = capture(target, trackedFiles(log.points));
  if (JSON.stringify(coverage) !== JSON.stringify({ files, excluded, deleted })) return 'changed';
  return 'ready';
}

// Offline only: the caller must establish there are no surviving workers first.
export function reconcile(target: Target & { verifyGit(): void }): ReturnType<typeof history> & { state: RecoveryState } {
  const log = history(target);
  try {
    const lock = join(target.dir, 'writer');
    if (exists(lock)) {
      const state = exists(join(directory(lock), 'incomplete')) ? 'incomplete' : 'interrupted';
      return { ...log, state };
    }
    try { target.verifyGit(); }
    catch { return { ...log, state: 'git-unavailable' }; }
    const state = checkCurrent(target, log);
    return { ...log, state: state === 'ready' && log.points.length === maxPoints ? 'full' : state };
  } catch { return { ...log, state: 'unsafe' }; }
}

export interface Lease {
  files: string;
  lock: string;
  followUp: boolean;
  prepareWrite(path: string, content: string): void;
  prepareTest(): void;
  periodic(edit?: { path: string; content: string }): void;
  finish(outcome: Terminal, requireHistory?: boolean, tests?: TestStatus, runId?: string): void;
}

function acquire(target: Target) {
  const lock = join(target.dir, 'writer');
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Workspace busy or interrupted.');
    throw error;
  }
  syncDirectory(target.dir);
  return lock;
}

function unlock(target: Target, lock: string) {
  fs.rmdirSync(lock);
  syncDirectory(target.dir);
}

// A review is not a run: share the writer lock but never advance checkpoint
// history. Once a Git or journal mutation begins, an exception must leave the
// marker for offline inspection. Only synchronous trusted host code runs here.
export interface PublicationGuard {
  current(): ReturnType<typeof readPoint>;
  begin(): void;
}
export function withPublicationLock<T>(target: Target, use: (guard: PublicationGuard) => T): T {
  const lock = acquire(target);
  let mutating = false;
  try {
    const result = use({
      current() {
        const log = history(target);
        const state = checkCurrent(target, log);
        if (state !== 'ready') throw new Error(`Recovery required: ${state}.`);
        return readPoint(target, log.lastGood!.id);
      },
      begin() { requireSpace(target.dir); mutating = true; },
    });
    mutating = false;
    return result;
  } finally {
    if (!mutating) unlock(target, lock);
  }
}

// Both fixed fixture batches and dynamic Pi calls hold one durable writer
// marker until the caller proves quiescence and completes a final capture.
export async function withLease<T>(target: Target & { verifyGit(): void }, minimum: number, use: (lease: Lease) => Promise<T>) {
  const { profile } = target.record;
  target.verifyGit(); // preserve preflight before touching even the writer marker
  const lock = acquire(target);
  let release = true; // a rejected Git preflight has not touched the workspace
  try {
    target.verifyGit(); // re-read the publication ledger and ref under the same exclusion
    release = false;
    const log = history(target);
    const state = checkCurrent(target, log);
    if (state !== 'ready') throw new Error(`Recovery required: ${state}.`);
    if (log.points.length + minimum > maxPoints) {
      release = true; // rejected plan, no gap; a smaller plan might fit
      throw new Error('Insufficient checkpoint capacity.');
    }
    const tracked = trackedFiles(log.points);
    const files = join(target.dir, 'files');
    let sequence = log.points.length;
    let coverage: Coverage = log.lastGood!;
    if (profile && coverage.excluded.length) throw new Error('Incomplete coding workspace coverage.');
    requireSpace(target.dir);
    let testing = false;
    function unchanged(current: Coverage) {
      if (current.excluded.length || JSON.stringify(coverage.files) !== JSON.stringify(current.files)) {
        throw new Error('Read-only workspace changed.');
      }
    }
    function checkpoint(event: Event, edit?: { path: string; content: string }) {
      if (release || sequence >= maxPoints) throw new Error('No checkpoint slot.');
      const snapshot = capture(target, tracked);
      if (profile && snapshot.coverage.excluded.length) throw new Error('Incomplete coding workspace coverage.');
      if (profile === 'read-only' || testing) unchanged(snapshot.coverage);
      if (edit) {
        // A successful exec alone is not proof the requested bytes landed, or
        // that no other file changed. Verify the actual copy before publication.
        const previous = coverage.files.find(f => f.path === edit.path);
        const data = Buffer.from(edit.content);
        const expected = coverage.files.filter(f => f.path !== edit.path);
        expected.push({ path: edit.path, mode: previous?.mode ?? 0o600, size: data.length, sha256: sha256(data) });
        if (JSON.stringify(expected.sort(byPath)) !== JSON.stringify(snapshot.coverage.files)) {
          throw new Error('Unexpected edit result.');
        }
      }
      save(target, ++sequence, event, snapshot);
      coverage = snapshot.coverage;
    }
    return await use({
      files, lock, followUp: log.points.some(p => p.kind === 'final' && p.requireHistory === true),
      prepareWrite(path, content) {
        // Reserve one point for the edit and one for settlement. Do not accept
        // a tool write that would be silently excluded or exceed capture limits.
        const previous = coverage.files.find(f => f.path === path);
        const total = coverage.files.reduce((sum, f) => sum + f.size, 0);
        if (sequence + 2 > maxPoints || (!previous && coverage.files.length >= limits.files) ||
            total - (previous?.size ?? 0) + Buffer.byteLength(content) > limits.total || secretName(path) ||
            (!tracked.has(path) && (generated(path) || ignoredPaths(target.repo, files, [path]).has(path)))) {
          throw new Error('Write outside checkpoint coverage.');
        }
        requireSpace(target.dir);
      },
      prepareTest() {
        requireSpace(target.dir);
        unchanged(capture(target, tracked).coverage);
        testing = true;
      },
      periodic(edit) { checkpoint({ kind: 'periodic' }, edit); requireSpace(target.dir); },
      finish(outcome, requireHistory, tests, runId) {
        checkpoint({ kind: 'final', outcome, requireHistory, tests, runId });
        release = true;
      },
    });
  } finally {
    if (release) {
      unlock(target, lock);
    } else {
      // Even if ENOSPC prevents recording the reason, the durable lock remains.
      try { fs.mkdirSync(join(lock, 'incomplete'), { mode: 0o700 }); } catch { /* fail closed */ }
    }
  }
}

export async function runBatches<T>(target: Target & { verifyGit(): void }, requested: readonly ((files: string) => Promise<T>)[],
    signal?: AbortSignal, runId?: string) {
  if (runId !== undefined && !uuid.test(runId)) throw new Error('Invalid run binding.');
  const batches = [...requested]; // capacity and finality must not change across awaits
  if (!batches.length) throw new Error('Expected at least one batch.');
  return withLease(target, batches.length, async lease => {
    const results: T[] = [];
    for (const [i, batch] of batches.entries()) {
      try {
        signal?.throwIfAborted();
        results.push(await batch(lease.files));
        signal?.throwIfAborted();
      } catch (error) {
        lease.finish(signal?.aborted ? 'cancelled' : 'failed', undefined, undefined, runId);
        throw error;
      }
      if (i + 1 < batches.length) lease.periodic();
    }
    lease.finish('succeeded', undefined, undefined, runId);
    return results;
  });
}

// Restore never opens the working tree, takes a writer lease or clears one.
export function restore(target: Target, id: string) {
  const { files, point } = readPoint(target, id);
  requireSpace(target.dir);
  const root = fs.mkdtempSync(join(target.dir, 'restore-'));
  const pending = join(root, 'pending');
  fs.mkdirSync(pending, { mode: 0o700 });
  writeTree(pending, files);
  const copy = inspectTree(pending).map(e => ({ ...e, data: readTreeFile(pending, e.path) }));
  if (JSON.stringify(describe(copy)) !== JSON.stringify(point.files)) throw new Error('Incomplete restore.');
  const path = join(root, 'files');
  fs.renameSync(pending, path);
  return { path, point };
}
