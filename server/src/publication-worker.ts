// Isolated mock invocation only. Serialize the synchronous registry off the
// HTTP/stream event loop. No credentials, prompts, paths or refs over this port.
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { publicationProject } from './config.ts';
import { uuid } from './domain.ts';
import { greetingBundle } from './git-base.ts';
import { directory, readPrivate, readTreeFile, syncDirectory } from './project-files.ts';
import { ProjectRegistry } from './projects.ts';
import type { Task } from './publication-demo.ts';

const port = parentPort!;
const project = publicationProject.id;
// Only the exact deterministic seed from greetingBundle, even after restart.
const approved = '0104a4a41dbc9502f9fc1ce7b3a96984e28a2f5400cc0eb126363f083e73df2e';
const root = directory(workerData.root);
const state = join(root, 'registry');
const marker = join(root, 'fixture.json');
const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
const create = { flag: 'wx', mode: 0o600, flush: true };

function initialize() {
  if (!exists(marker)) {
    if (!workerData.fresh) throw new Error('Missing fixture identity.');
    // Never adopt a pre-existing registry or resume a partial initialization.
    mkdirSync(state, { mode: 0o700 });
    const registry = new ProjectRegistry(state);
    const seed = join(state, 'seed.git');
    mkdirSync(seed, { mode: 0o700 });
    const { branch, commit, bundle } = greetingBundle(seed);
    if (commit !== approved) throw new Error('Unexpected synthetic seed.');
    writeFileSync(join(state, 'incoming', `${project}.bundle`), bundle, create);
    registry.register({ id: project, branch, commit });
    const destination = registry.createFixtureDestination(project);
    writeFileSync(marker, JSON.stringify({ version: 1, commit, destination }), create);
    syncDirectory(root);
  }
  for (const name of ['incoming', 'projects', 'agents']) directory(join(directory(state), name));
  const registry = new ProjectRegistry(state);
  const saved = JSON.parse(readPrivate(marker).toString());
  if (saved.version !== 1 || saved.commit !== approved || !uuid.test(saved.destination)) throw new Error('Wrong fixture identity.');
  function verify() {
    const base = registry.project(project);
    const id = readPrivate(join(state, 'projects', project, 'destination-id')).toString();
    if (base.commit !== approved || base.branch !== 'main' || saved.destination !== id) throw new Error('Fixture changed.');
  }
  verify();
  return { registry, verify };
}

const { registry, verify } = initialize();

async function execute(task: Task) {
  const { agentId, runId } = task;
  if (!uuid.test(agentId) || !uuid.test(runId)) throw new Error('Invalid binding.');
  verify();
  const binding = { synthetic: true, runId };
  switch (task.kind) {
    case 'turn': {
      if (Atomics.load(task.cancelled, 0)) return { completed: false };
      if (task.first && !exists(join(state, 'agents', agentId))) registry.createWorkspace(project, agentId);
      // One fixed, quiescent batch. The only inputs are the verified previous
      // fixture bytes. No model, user text, shell, evaluation or host tests.
      const stop = new AbortController();
      await registry.runBatches(project, agentId, [async files => {
        if (Atomics.load(task.cancelled, 0)) return stop.abort();
        const previous = readTreeFile(files, 'greeting.txt').toString();
        const match = /^Hello, reader ([1-9][0-9]?)!\n$/.exec(previous);
        if (previous !== 'Hello!\n' && !match) throw new Error('Unexpected example.');
        const count = match ? Number(match[1]) + 1 : 1;
        if (count === 1) unlinkSync(join(files, 'old.txt'));
        writeFileSync(join(files, 'greeting.txt'), `Hello, reader ${count}!\n`, { mode: 0o600 });
        writeFileSync(join(files, 'visits.txt'), `Visits: ${count}\n`, { mode: 0o600 });
        if (Atomics.load(task.cancelled, 0)) stop.abort();
      }], stop.signal, runId);
      return { completed: true };
    }
    case 'status': return { ...binding, ...registry.publicationDetails(project, agentId, runId) };
    case 'preview': {
      const { profile, ...view } = registry.reviewPublication(project, agentId, task.proposal, runId);
      if (profile !== 'fixture-batch') throw new Error('Wrong fixture profile.');
      return { ...binding, ...view };
    }
    case 'confirm': return { ...binding, ...registry.confirmPublication(project, agentId, task.key,
      task.confirmation, { runId, lookupOnly: task.lookupOnly }) };
  }
}

function failure(error: unknown) {
  const reason = error instanceof Error ? error.message : '';
  if (reason === 'Stale publication review.') return 'stale_publication';
  if (reason === 'No confirmed publication receipt.') return 'unconfirmed';
  if (reason === 'Invalid or sensitive commit message.' || reason === 'Invalid publication action.') return 'invalid';
  if (/^(No changes|No outgoing|Too many outgoing|Uncommitted|Sensitive or|Incomplete or excluded|Publication requires)/.test(reason)) {
    return 'publication_blocked';
  }
  return 'inspection_required';
}

let queue = Promise.resolve();
port.on('message', (task: Task) => {
  queue = queue.then(async () => {
    const agentId = task.agentId;
    try {
      const value = await execute(task);
      if (Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) throw new Error('Fixture response too large.');
      port.postMessage({ agentId, value });
    } catch (error) { port.postMessage({ agentId, code: failure(error) }); }
  });
});
port.postMessage({ ready: true });
