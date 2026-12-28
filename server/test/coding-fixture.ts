import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Profile } from '../src/coding.ts';
import { fixtureModel } from '../src/pi-fixture.ts';
import type { Job } from '../src/rpc.ts';
import { probeImageId as image, python, type Podman } from '../src/sandbox.ts';
import { syntheticProject } from './project-fixture.ts';

export const read = { name: 'project_read', args: { path: 'src/number' } };
export const write = { name: 'project_write', args: { path: 'src/answer.py', content: 'answer = 2 * 21\n' } };
export const reopen = { name: 'project_read', args: { path: 'src/answer.py' } };
export const suite = { name: 'project_test', args: {} };

export function codingProjectFixture(root: string, projectId = 'example') {
  const f = syntheticProject(root, 'sha256', projectId);
  mkdirSync(join(f.source, 'tests'));
  // A fixed disposable unittest for the opt-in container, never run by host tests.
  writeFileSync(join(f.source, 'tests/test_answer.py'), `import unittest, runpy
class Answer(unittest.TestCase):
    def test_answer(self):
        self.assertEqual(runpy.run_path('src/answer.py')['answer'], 42)
`);
  f.src('add', 'tests');
  f.src('commit', '-qm', 'synthetic suite');
  f.send();
  f.registry.register({ ...f.approval, commit: f.src('rev-parse', 'HEAD').toString().trim() });
  return f;
}

export function codingFixture(root: string, profile: Profile = 'project-write') {
  const f = codingProjectFixture(root);
  const agent = randomUUID();
  f.registry.createWorkspace(f.id, agent, profile);
  const dir = join(f.state, 'agents', agent);
  const controller = new AbortController();
  const job: Job = { id: agent, modelId: fixtureModel, prompt: 'edit', requireHistory: false,
    emit() {}, running() {}, signal: controller.signal };
  return { ...f, job, agent, dir, files: join(dir, 'files'), controller };
}

// Offline double: only these *literal* fixture operations are simulated. Never
// run Python, interpret source or resolve a model-supplied path on the host.
export function fakePodman(files: string, profile: Profile = 'project-write', testResult: 'passed' | 'failed' = 'passed') {
  const writable = profile === 'project-write';
  let mode: string;
  const creates: string[][] = [];
  const requests: unknown[] = [];
  const removed: string[] = [];
  const roots: string[] = [];
  let id = '';
  let nonce = '';
  let started = false;
  let violation: unknown;
  const invoke: Podman = async (argv, env, input, signal) => {
    try {
      assert.deepEqual(argv.slice(0, 2), ['--remote=false', `--hooks-dir=${env.HOME}/hooks`]);
      assert.match(env.HOME!, /^\/tmp\/relay-2d-\w{6}$/);
      const args = argv.slice(2);
      if (args[0] !== 'exec') assert.equal(input, undefined);
      switch (args[0]) {
        case 'info':
          roots.push(env.HOME!);
          return JSON.stringify({ host: { security: { rootless: true, seccompEnabled: true, selinuxEnabled: true },
            serviceIsRemote: false, cgroupVersion: 'v2', cgroupManager: 'systemd', cgroupControllers: ['cpu', 'memory', 'pids'] } });
        case 'image':
          assert.deepEqual(args, ['image', 'inspect', '--format={{.ID}}', image]);
          return image;
        case 'create':
          assert.equal(id, '');
          creates.push(args);
          mode = JSON.parse(readFileSync(join(files, '../writer/container.json'), 'utf8')).mode;
          if (!writable) assert.equal(mode, 'ro');
          else assert.ok(mode === 'test' || mode === 'rw');
          assert.match(args[1]!, /^--name=relay-2d-[0-9a-f-]{36}$/);
          nonce = args[1]!.slice('--name=relay-2d-'.length);
          assert.equal(args[2], `--label=dev.relay.coding=${nonce}`);
          for (const flag of ['--pull=never', '--network=none', '--user=1000:1000', '--cap-drop=ALL', '--timeout=90',
            '--read-only', '--security-opt=no-new-privileges', '--http-proxy=false', '--unsetenv-all', image]) {
            assert.ok(args.includes(flag), flag);
          }
          assert.deepEqual(args.filter(a => /^--(volume|mount|device|privileged|env|secret)/.test(a)),
            [`--volume=${files}:/work:${mode === 'rw' ? 'rw' : 'ro'},Z,bind,rprivate,noexec,nosuid,nodev`]);
          id = creates.length.toString(16).padStart(64, 'a');
          return id;
        case 'container':
          assert.ok(id && args[1] === 'inspect' && args.at(-1) === id);
          if (args[2] === '--format={{json .Mounts}}') {
            return JSON.stringify([{ Type: 'bind', Source: files, Destination: '/work', RW: mode === 'rw' }]);
          }
          assert.match(args[2]!, /dev\.relay\.coding/);
          return `${id} relay-2d-${nonce} ${image} ${nonce}`;
        case 'start':
          assert.deepEqual(args, ['start', id]);
          started = true;
          return id;
        case 'exec': {
          assert.ok(started && !signal?.aborted);
          assert.deepEqual(args.slice(0, -3), ['exec', '--interactive', id, python, '-I', '-B', '-S', '-c']);
          assert.equal(args.at(-3), readFileSync(new URL('../coding-worker.py', import.meta.url), 'utf8'));
          assert.equal(args.at(-2), mode);
          assert.match(args.at(-1)!, /^net:\[\d+\]$/);
          const req = JSON.parse(input!);
          requests.push(req);
          const reply = (text: string) => JSON.stringify({ ok: true, text });
          if (req.name === 'probe') return reply('ready');
          assert.equal(req.name === 'project_test', mode === 'test');
          if (req.name === 'project_read' && req.args.path === 'src/number') return reply(readFileSync(join(files, 'src/number'), 'utf8'));
          assert.ok(writable);
          if (req.name === 'project_write') {
            assert.deepEqual(req, write);
            writeFileSync(join(files, 'src/answer.py'), write.args.content, { mode: 0o600 });
            return reply('written');
          }
          const answer = readFileSync(join(files, 'src/answer.py'), 'utf8');
          if (req.name === 'project_read') { assert.deepEqual(req, reopen); return reply(answer); }
          assert.deepEqual(req, suite);
          assert.equal(answer, write.args.content);
          return JSON.stringify({ ok: testResult === 'passed', text: testResult }); // never run Python
        }
        case 'ps':
          assert.deepEqual(args, ['ps', '--all', '--no-trunc', `--filter=label=dev.relay.coding=${nonce}`, '--format={{.ID}}']);
          return id;
        case 'rm':
          assert.deepEqual(args, ['rm', '--force', '--time=1', id]);
          removed.push(id);
          started = false;
          id = '';
          return '';
        default: assert.fail('unexpected Podman operation');
      }
    } catch (error) { violation = error; throw error; }
  };
  return { invoke, creates, requests, removed, roots, verify() { if (violation) throw violation; } };
}
