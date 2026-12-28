// Only tests can construct this bridge. No registration, URL, configuration
// switch or interpreter for user input. Pi's prompts and calls are fixed.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { codingPi } from '../src/coding-pi.ts';
import { checkPiVersion } from '../src/config.ts';
import { fixtureModel } from '../src/pi-fixture.ts';
import { codingProject, type ScriptedCoding } from '../src/publication-demo.ts';
import { codingProjectFixture, fakePodman, read, reopen, suite, write } from './coding-fixture.ts';
import { codingScript } from './coding-script.ts';

export function codingPublication(root: string, executable?: string) {
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  if (executable !== undefined) {
    if (!executable.startsWith('/')) throw new Error('Absolute Pi 1.9.0 path required.');
    checkPiVersion(executable, home);
  }
  const fixture = codingProjectFixture(root, codingProject.id);
  const { registry, id } = fixture;
  registry.createFixtureDestination(id);
  const turns = new Map<string, number>();
  const coding: ScriptedCoding = {
    registry,
    async run(job, runId) {
      const n = (turns.get(job.id) ?? 0) + 1;
      if (n === 1) registry.createWorkspace(id, job.id, 'project-write');
      turns.set(job.id, n);
      // Missing, failing, passing, missing again, passing again. An earlier
      // pass must never allow a push after a follow-up skipped its tests.
      const steps = n === 1 ? [read, write] : n === 4 ? [reopen] : [reopen, suite];
      const result = n === 2 ? 'failed' : 'passed';
      const fake = fakePodman(join(fixture.state, 'agents', job.id, 'files'), 'project-write', result);
      const prompt = `Synthetic turn ${n}`;
      const provider = executable ? await codingScript(home, 'project-write', steps, n, 'Synthetic turn 1', prompt, result) : null;
      try {
        const outcome = await registry.runCoding(id, { ...job, modelId: fixtureModel, prompt }, fake.invoke,
          (profile, dispatch) => {
            if (executable && provider) return codingPi(home, executable, provider.dir, profile, dispatch);
            // Offline API tests exercise the same leases and tool policy without a CLI.
            return async run => {
              run.running();
              for (const step of steps) await dispatch(step);
              return { state: 'succeeded' };
            };
          }, runId);
        fake.verify();
        if (!job.signal.aborted) {
          provider?.verify();
          assert.equal(fake.removed.length, steps.includes(suite) ? 2 : 1);
          assert.equal(registry.reconcile(id, job.id).state, 'ready');
        }
        return outcome;
      } finally { provider?.close(); }
    },
  };
  return { fixture, coding };
}
