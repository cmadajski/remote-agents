// Real Pi, isolated HOME and a scripted loopback model only. Podman is a
// double unless the operator explicitly supplies --podman and the pinned ID.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { codingPi } from '../src/coding-pi.ts';
import { toolNames } from '../src/coding.ts';
import { checkPiVersion } from '../src/config.ts';
import type { Activity } from '../src/domain.ts';
import { scriptedProvider } from '../src/pi-fixture.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { codingFixture, fakePodman, read, reopen, suite, write } from './coding-fixture.ts';
import { localPodman } from './local-podman.ts';

const executable = process.env.RELAY_TEST_PI;
const args = process.argv.slice(2);
if (!executable?.startsWith('/') || (args.length && !(args.length === 2 && args[0] === '--podman'))) {
  throw new Error('Set RELAY_TEST_PI to an absolute Pi 1.9.0 path; optional: --podman APPROVED_LOCAL_PYTHON_IMAGE_ID');
}
const real = args.length ? localPodman(args[1]!) : undefined;
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());
const root = mkdtempSync('/tmp/relay-coding-');
if (real) console.log(`Disposable fixture for this invocation: ${root}`);
const home = join(root, 'home');
mkdirSync(home, { mode: 0o700 });
let safe = true;
try {
  checkPiVersion(executable, home);
  for (const profile of ['read-only', 'project-write'] as const) {
    const area = join(root, profile);
    mkdirSync(area, { mode: 0o700 });
    const fixture = codingFixture(area, profile);
    const fake = fakePodman(fixture.files, profile);
    const invoke = real ?? fake.invoke;
    const turns = profile === 'read-only' ? [[read]] : [[read, write, suite], [reopen]];
    const expected = new Map([[read, '21'], [write, 'written'], [suite, 'passed'], [reopen, 'answer = 2 * 21']]);
    for (const [index, tools] of turns.entries()) {
      const events: Activity[] = [];
      const job = { ...fixture.job, prompt: index ? 'follow up' : `first ${profile}`, signal: stop.signal,
        emit: (event: Activity) => events.push(event) };
      const calls = [...tools];
      let previous: typeof tools[number] | undefined;
      let done = false;
      const provider = await scriptedProvider(home, async (request, res) => {
        const { model, messages } = request;
        assert.equal(model, 'stations');
        assert.deepEqual(request.tools.map(t => t.function.name).sort(), toolNames(profile).sort());
        const prompts = messages.filter(m => m.role === 'user');
        assert.equal(prompts.length, index + 1);
        assert.ok(JSON.stringify(prompts[0]!.content).includes(`first ${profile}`));
        assert.ok(JSON.stringify(prompts.at(-1)!.content).includes(job.prompt));
        assert.equal(messages.at(-1)?.role, previous ? 'tool' : 'user');
        if (previous) assert.ok(JSON.stringify(messages.at(-1)!.content).includes(expected.get(previous)!));
        const next = calls.shift();
        previous = next;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        function send(delta: object, finish_reason: string | null = null) {
          res.write(`data: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', model, created: 1,
            choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        }
        send({ role: 'assistant' });
        if (next) {
          send({ tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: 'function',
            function: { name: next.name, arguments: JSON.stringify(next.args) } }] });
          send({}, 'tool_calls');
        } else {
          send({ content: 'Synthetic turn complete.' });
          send({}, 'stop');
          done = true;
        }
        res.end('data: [DONE]\n\n');
      });
      const registry = new ProjectRegistry(fixture.state);
      try {
        safe = false;
        const outcome = await registry.runCoding(fixture.id, job, invoke,
          (scope, dispatch) => codingPi(home, executable, provider.dir, scope, dispatch));
        safe = !existsSync(join(fixture.dir, 'writer'));
        fake.verify();
        assert.equal(outcome.state, 'succeeded', outcome.message);
        assert.ok(done && !calls.length && safe);
        assert.deepEqual(events.filter(e => e.type === 'tool.finished').map(e => [e.payload.name, e.payload.status]),
          tools.map(t => [t.name, 'success']));
        assert.ok(!JSON.stringify(events).includes('answer.py') && !JSON.stringify(events).includes('answer ='));
        assert.equal(registry.reconcile(fixture.id, job.id).state, 'ready');
        if (profile === 'project-write') assert.equal(readFileSync(join(fixture.files, 'src/answer.py'), 'utf8'), write.args.content);
        console.log(`passed ${profile} turn ${index + 1} (${real ? 'local Podman' : 'Podman double'})`);
      } finally { provider.close(); }
    }
    if (!real) assert.equal(new Set(fake.removed).size, profile === 'read-only' ? 1 : 3);
  }
} finally {
  if (safe || !real) rmSync(root, { recursive: true });
  else console.error(`Inspect retained synthetic state and writer/container.json before cleanup: ${root}`);
}
