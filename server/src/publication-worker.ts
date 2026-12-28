// Isolated mock invocation only. Serialize the synchronous registry off the
// HTTP/stream event loop. No credentials, prompts, paths or refs over this port.
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { publicationProject } from './config.ts';
import { uuid } from './domain.ts';
import { greetingBundle, greetingCommit as approved } from './git-base.ts';
import { directory, readPrivate, readTreeFile, syncDirectory } from './project-files.ts';
import { ProjectRegistry } from './projects.ts';
import type { Task } from './publication-demo.ts';
import { bounded, failureCode, perform } from './publication-actions.ts';

const port = parentPort!;
const project = publicationProject.id;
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
  if (task.kind !== 'turn') return perform(registry, project, 'fixture-batch', task);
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

let queue = Promise.resolve();
port.on('message', (task: Task) => {
  queue = queue.then(async () => {
    const agentId = task.agentId;
    try {
      port.postMessage({ agentId, value: bounded(await execute(task)) });
    } catch (error) { port.postMessage({ agentId, code: failureCode(error) }); }
  });
});
port.postMessage({ ready: true });
