// Phase 2B host library for synthetic exports only. Independent of the scratch
// supervisor, SQLite state and RPC. No client-supplied paths or execution profiles.
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync,
  realpathSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { uuid } from './domain.ts';
import { type Base, checkPath, createBranch, importBundle, limits, materialize, objectFormat, verifyBranch } from './git-base.ts';

export type Approval = Base & { id: string };

function projectId(id: string) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || id === 'scratch') {
    throw new Error('Invalid local project ID.');
  }
  return id;
}

function directory(path: string) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) || realpathSync(path) !== path) {
    throw new Error('Expected an owned, private, canonical directory.');
  }
  return path;
}

function reserve(path: string, message: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(message);
    throw error;
  }
  return path;
}

function readPrivate(path: string, max = 4096) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid!() || s.nlink !== 1 || (s.mode & 0o077) || s.size > max) {
      throw new Error('Unsafe or oversized private file.');
    }
    const bytes = Buffer.alloc(s.size);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    if (n !== s.size) throw new Error('Incomplete private file.');
    return bytes;
  } finally { closeSync(fd); }
}

function publish(dir: string, value: object) {
  const pending = join(dir, 'pending.json');
  writeFileSync(pending, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  renameSync(pending, join(dir, 'record.json'));
}

// Quiescent fixture check, not a secure traversal primitive for a live mount.
// Never reuse a redirected directory or pass links/special files to a later relabel.
function validateFiles(root: string) {
  let remaining = limits.files * limits.depth;
  let files = 0;
  let total = 0;
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  function visit(relative: string) {
    const names = readdirSync(join(root, relative), { encoding: 'buffer' });
    remaining -= names.length;
    if (remaining < 0) throw new Error('Too many workspace entries.');
    for (const name of names) {
      const path = relative + utf8.decode(name);
      checkPath(path);
      const stat = lstatSync(join(root, path));
      if (stat.uid !== process.getuid!() || (stat.mode & 0o6000)) throw new Error('Unsafe workspace owner or mode.');
      if (stat.isDirectory()) {
        visit(path + '/');
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe workspace entry.');
      total += stat.size;
      files++;
      if (files > limits.files || stat.size > limits.file || total > limits.total) throw new Error('Oversized workspace.');
    }
  }
  visit('');
}

export class ProjectRegistry {
  private readonly root: string;

  constructor(root: string) {
    this.root = directory(root);
    for (const name of ['incoming', 'projects', 'agents']) {
      const path = join(root, name);
      if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
      directory(path);
    }
  }

  private area(name: 'incoming' | 'projects' | 'agents') {
    return directory(join(directory(this.root), name));
  }

  // The trusted operator supplies the ID and approval independently of the
  // export. Only incoming/<id>.bundle is read; no desktop path is ever accepted.
  register({ id, branch, commit }: Approval) {
    const record = { version: 1, id: projectId(id), branch, commit, objectFormat: objectFormat({ branch, commit }) };
    const bundle = readPrivate(join(this.area('incoming'), `${id}.bundle`), limits.bundle);
    const dir = reserve(join(this.area('projects'), id), 'Project already registered or pending.');
    try {
      const repo = join(dir, 'repo.git');
      mkdirSync(repo, { mode: 0o700 });
      importBundle(repo, record, bundle);
      publish(dir, record);
    } catch (error) {
      rmSync(dir, { recursive: true }); // unpublished import only; never remove the export
      throw error;
    }
    return { ...record, excluded: ['staged edits', 'unstaged edits', 'untracked and ignored working files', 'other refs'] };
  }

  private load(id: string) {
    const dir = directory(join(this.area('projects'), projectId(id)));
    const record = JSON.parse(readPrivate(join(dir, 'record.json')).toString());
    const { branch, commit } = record;
    const format = objectFormat({ branch, commit });
    if (record.version !== 1 || record.id !== id || record.objectFormat !== format) throw new Error('Invalid project record.');
    const repo = directory(join(dir, 'repo.git'));
    verifyBranch(repo, branch, commit);
    return { repo, base: { id, branch, commit } as Approval };
  }

  project(id: string) { return this.load(id).base; }

  private target(id: string, agentId: string) {
    if (typeof agentId !== 'string' || !uuid.test(agentId) || agentId !== agentId.toLowerCase()) {
      throw new Error('Invalid workspace ID.');
    }
    const { repo, base } = this.load(id);
    const dir = join(this.area('agents'), agentId);
    const record = { version: 1, projectId: id, agentId, baseCommit: base.commit, branch: `relay/${agentId}` };
    return { repo, dir, record };
  }

  createWorkspace(id: string, agentId: string) {
    const { repo, dir, record } = this.target(id, agentId);
    reserve(dir, 'Workspace already exists or is pending.');
    const files = join(dir, 'files');
    try {
      mkdirSync(files, { mode: 0o700 });
      materialize(repo, record.baseCommit, files);
    } catch (error) {
      rmSync(dir, { recursive: true }); // only our new, unpublished copy
      throw error;
    }
    // From ref creation onward, preserve ambiguous state for reconciliation.
    // Never reuse an agent ID or silently reset a surviving branch or files.
    createBranch(repo, record.branch, record.baseCommit);
    publish(dir, record);
    return record;
  }

  // Exclusive across registry instances/processes. A crash leaves a blocking
  // marker outside the files; no timeout-based lock stealing or automatic retry.
  async withWriter<T>(id: string, agentId: string, use: (files: string) => Promise<T>): Promise<T> {
    const { repo, dir, record } = this.target(id, agentId);
    const lock = reserve(join(directory(dir), 'writer'), 'Workspace busy or interrupted.');
    try {
      if (readPrivate(join(dir, 'record.json')).toString() !== JSON.stringify(record)) {
        throw new Error('Workspace identity mismatch.');
      }
      verifyBranch(repo, record.branch, record.baseCommit);
      const files = directory(join(dir, 'files'));
      validateFiles(files);
      const result = await use(files);
      validateFiles(directory(files));
      return result;
    } finally { rmdirSync(lock); }
  }
}
