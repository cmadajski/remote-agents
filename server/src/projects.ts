// Phase 2B–2F host library for synthetic exports only. Independent of the scratch
// supervisor, SQLite state and RPC. No client-supplied paths or execution profiles.
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toolNames, type Profile } from './coding.ts';
import { runTools, type CodingPi } from './coding-runner.ts';
import { uuid } from './domain.ts';
import { type Base, baseFiles, createBranch, importBundle, limits, objectFormat, verifyBare, verifyBranch } from './git-base.ts';
import { directory, readPrivate, syncDirectory, writeTree } from './project-files.ts';
import { establishBaseline, reconcile, restore, runBatches, withLease } from './recovery.ts';
import {
  confirmPublication, createDestination, publicationDetails, publicationStatus, publishedTip, reviewPublication,
  type Confirmation, type Proposal, type PublicationScope,
} from './publication.ts';
import type { Job } from './rpc.ts';
import { probeImageId, type Podman } from './sandbox.ts';

export type Approval = Base & { id: string };

function verifyBase({ repo, base }: { repo: string; base: Approval }) {
  verifyBare(directory(repo), base);
  verifyBranch(repo, base.branch, base.commit);
}

function projectId(id: string) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || id === 'scratch') {
    throw new Error('Invalid local project ID.');
  }
  return id;
}

function reserve(path: string, message: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(message);
    throw error;
  }
}

function publish(dir: string, value: object) {
  const pending = join(dir, 'pending.json');
  writeFileSync(pending, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
  renameSync(pending, join(dir, 'record.json'));
  syncDirectory(dir);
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
    syncDirectory(root);
  }

  private area(name: 'incoming' | 'projects' | 'agents') {
    return directory(join(directory(this.root), name));
  }

  // The trusted operator supplies the ID and approval independently of the
  // export. Only incoming/<id>.bundle is read; no desktop path is ever accepted.
  register({ id, branch, commit }: Approval) {
    const record = { version: 1, id: projectId(id), branch, commit, objectFormat: objectFormat({ branch, commit }) };
    const bundle = readPrivate(join(this.area('incoming'), `${id}.bundle`), limits.bundle);
    const parent = this.area('projects');
    const dir = join(parent, id);
    reserve(dir, 'Project already registered or pending.');
    try {
      const repo = join(dir, 'repo.git');
      mkdirSync(repo, { mode: 0o700 });
      importBundle(repo, record, bundle);
    } catch (error) {
      rmSync(dir, { recursive: true }); // unpublished import only; never remove the export
      throw error;
    }
    publish(dir, record);
    syncDirectory(parent);
    return { ...record, excluded: ['staged edits', 'unstaged edits', 'untracked and ignored working files', 'other refs'] };
  }

  private load(id: string) {
    const dir = directory(join(this.area('projects'), projectId(id)));
    const record = JSON.parse(readPrivate(join(dir, 'record.json')).toString());
    const { branch, commit } = record;
    const format = objectFormat({ branch, commit });
    if (record.version !== 1 || record.id !== id || record.objectFormat !== format) throw new Error('Invalid project record.');
    return { repo: join(dir, 'repo.git'), base: { id, branch, commit } as Approval };
  }

  project(id: string) {
    const project = this.load(id);
    verifyBase(project);
    return project.base;
  }

  private target(id: string, agentId: string) {
    if (typeof agentId !== 'string' || !uuid.test(agentId) || agentId !== agentId.toLowerCase()) {
      throw new Error('Invalid workspace ID.');
    }
    const { repo, base } = this.load(id);
    const dir = join(this.area('agents'), agentId);
    function binding(profile?: Profile) {
      if (profile !== undefined) toolNames(profile); // reject unknown scopes, never default to writable
      return { version: profile === undefined ? 2 : 3, projectId: id, agentId, baseCommit: base.commit,
        branch: `relay/${agentId}`, ...(profile === undefined ? {} : { profile, image: probeImageId }) };
    }
    return { repo, dir, binding, base };
  }

  // Only the trusted host can opt a fresh synthetic workspace into coding.
  createWorkspace(id: string, agentId: string, profile?: Profile) {
    const target = this.target(id, agentId);
    const record = target.binding(profile);
    verifyBase(target);
    const { repo, dir } = target;
    const base = baseFiles(repo, record.baseCommit);
    reserve(dir, 'Workspace already exists or is pending.');
    const files = join(dir, 'files');
    try {
      mkdirSync(files, { mode: 0o700 });
      writeTree(files, base);
    } catch (error) {
      rmSync(dir, { recursive: true }); // only our new, unpublished copy
      throw error;
    }
    // Preserve ambiguous ref creation or checkpoint failures. Publish the
    // workspace identity only after verifying a restorable committed baseline.
    createBranch(repo, record.branch, record.baseCommit);
    establishBaseline({ repo, dir, record }, base);
    publish(dir, record);
    syncDirectory(this.area('agents'));
    return record;
  }

  private workspace(id: string, agentId: string) {
    const target = this.target(id, agentId);
    const saved = readPrivate(join(directory(target.dir), 'record.json')).toString();
    const record = target.binding(JSON.parse(saved).profile);
    if (saved !== JSON.stringify(record)) {
      throw new Error('Workspace identity mismatch.');
    }
    // Restore is read-only with respect to Git. Loss of refs must not make an
    // otherwise verified comparison copy inaccessible or permit a new writer.
    const workspace = { dir: target.dir, repo: target.repo, base: target.base, record };
    function verifyGit() {
      verifyBase(target);
      verifyBranch(target.repo, record.branch, publishedTip(workspace));
    }
    return { ...workspace, verifyGit };
  }

  // Phase 2F is an operator-only proof on private local fixtures. There is no
  // path, URL, refspec, credential or Pi-provided destination argument.
  createFixtureDestination(id: string) {
    const { repo, base } = this.load(id);
    const bundle = readPrivate(join(this.area('incoming'), `${id}.bundle`), limits.bundle);
    return createDestination(repo, base, bundle);
  }

  publicationDetails(id: string, agentId: string, scope: PublicationScope, failed = false) {
    return publicationDetails(this.workspace(id, agentId), scope, failed);
  }

  reviewPublication(id: string, agentId: string, proposal: Proposal, scope?: PublicationScope) {
    return reviewPublication(this.workspace(id, agentId), proposal, scope);
  }

  confirmPublication(id: string, agentId: string, key: string, confirmation: Confirmation,
      binding?: PublicationScope & { lookupOnly: boolean }) {
    return confirmPublication(this.workspace(id, agentId), key, confirmation, binding, binding?.lookupOnly);
  }

  publicationStatus(id: string, agentId: string) { return publicationStatus(this.workspace(id, agentId)); }

  reconcile(id: string, agentId: string) { return reconcile(this.workspace(id, agentId)); }

  restore(id: string, agentId: string, checkpointId: string) {
    return restore(this.workspace(id, agentId), checkpointId);
  }

  async runCoding(id: string, job: Job, invoke: Podman, pi: CodingPi, runId?: string) {
    if (runId !== undefined && !uuid.test(runId)) throw new Error('Invalid run binding.');
    const target = this.workspace(id, job.id);
    const { profile } = target.record;
    if (!profile) throw new Error('No coding profile.');
    return withLease(target, 1, lease => runTools(lease, profile, job, invoke, pi, runId));
  }

  async runBatches<T>(id: string, agentId: string, batches: readonly ((files: string) => Promise<T>)[],
      signal?: AbortSignal, runId?: string) {
    const target = this.workspace(id, agentId);
    if (target.record.profile) throw new Error('Coding workspaces require the scoped runner.');
    return runBatches(target, batches, signal, runId);
  }

  async withWriter<T>(id: string, agentId: string, use: (files: string) => Promise<T>): Promise<T> {
    const [result] = await this.runBatches(id, agentId, [use]);
    return result!;
  }
}
