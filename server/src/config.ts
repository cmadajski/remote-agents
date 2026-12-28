import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fixtureModel, startFixture } from './pi-fixture.ts';

export const project = { id: 'scratch', name: 'Relay scratch (disposable)', executionProfileIds: ['scratch'] };
export const inputProject = {
  id: 'input-demo', name: 'Station · confirmation test', executionProfileIds: ['fixture-confirm'],
};
export const reviewProject = {
  id: 'review-demo', name: 'Greetings · review demo', executionProfileIds: ['demo-read', 'demo-write'],
  environments: [
    { id: 'python-demo', name: 'Python · clean example' },
    { id: 'assets-demo', name: 'Assets · blocked example' },
  ],
};
export const publicationProject = {
  id: 'publication-demo', name: 'Greetings · local Git demo', executionProfileIds: ['fixture-edit'],
  environments: [{ id: 'local-git', name: 'Disposable local Git' }],
};
export type Backend = { adapter: 'mock'; reviewFixture?: true; publicationFixture?: true } | {
  adapter: 'pi'; executable: string; fixture?: (root: string) => ReturnType<typeof startFixture>;
};
export interface Config {
  backend: Backend;
  root: string;
  models: string[];
  concurrency: number;
  verifier: Buffer;
}

export function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = statSync(path);
  if (!info.isDirectory() || realpathSync(path) !== path || info.uid !== process.getuid!() || (info.mode & 0o077)) {
    throw new Error('Expected a private, owned, non-symlink directory (0700).');
  }
  return path;
}
export function stateDir() {
  return privateDir(resolve(process.env.RELAY_STATE_DIR ?? '.relay'));
}
export function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

export function workerEnv(root: string) {
  return { HOME: root, PATH: `${dirname(process.execPath)}:/usr/bin`, PI_OFFLINE: '1' };
}

export function checkPiVersion(executable: string, root: string) {
  const version = execFileSync(executable, ['--version'], {
    cwd: root, env: workerEnv(root), timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (version.trim() !== '1.9.0') throw new Error('Only Pi 1.9.0 has been validated.');
}

// Only Ollama uses a single explicit tag separator here. Never interpret Pi thinking suffixes as tags.
export function isTaggedOllamaModel(id: string) {
  return /^ollama\/[a-zA-Z0-9][\w.-]{0,63}:[a-zA-Z0-9][\w.-]{0,63}$/.test(id) &&
    !/:(?:off|minimal|low|medium|high|xhigh|max)$/i.test(id) && !/cloud/i.test(id);
}

export function allowedModelId(id: string) {
  return isTaggedOllamaModel(id) || (/^[a-zA-Z0-9][\w.-]{0,63}\/[a-zA-Z0-9][\w./-]{0,127}$/.test(id) &&
    !id.startsWith('mock/') && !id.startsWith('relay-fixture/'));
}

// Separate entrypoint only: never pick up the default state directory or a Pi
// adapter when running the end-to-end local Git example.
export function publicationConfig(): Config {
  if (process.env.RELAY_ADAPTER !== 'mock' || !process.env.RELAY_STATE_DIR) {
    throw new Error('Publication demo requires explicit mock and disposable RELAY_STATE_DIR.');
  }
  const settings = config();
  return { ...settings, root: privateDir(join(settings.root, 'publication-fixture')),
    backend: { adapter: 'mock', publicationFixture: true } };
}

export function config(reviewFixture = false): Config {
  const root = stateDir();
  const verifier = readFileSync(join(root, 'token.sha256'));
  if (verifier.length !== 32) throw new Error('Invalid token verifier.');
  const concurrency = Number(process.env.RELAY_CONCURRENCY ?? 2);
  if (![1, 2].includes(concurrency)) throw new Error('Expected concurrency 1 or 2.');
  const mode = process.env.RELAY_ADAPTER ?? 'mock';
  if (reviewFixture && mode !== 'mock') throw new Error('Review fixture requires the mock adapter.');
  if (mode === 'mock') {
    const backend: Backend = reviewFixture ? { adapter: 'mock', reviewFixture: true } : { adapter: 'mock' };
    return { root: reviewFixture ? privateDir(join(root, 'review-fixture')) : root,
      verifier, concurrency, backend, models: ['mock/fixture'] };
  }
  if ((mode !== 'pi' && mode !== 'pi-fixture') || process.getuid!() === 0 || userInfo().username !== 'relay') {
    throw new Error('Pi mode requires the dedicated non-root relay account.');
  }
  const executable = process.env.RELAY_PI ?? '';
  if (!isAbsolute(executable) || !statSync(executable).isFile()) throw new Error('Set an absolute RELAY_PI path.');
  if (mode === 'pi-fixture') {
    if (process.env.RELAY_MODELS !== undefined) throw new Error('Do not configure live models for the Pi fixture.');
    // Share only the Relay verifier, never sessions, SQLite, Pi configuration or HOME with live Pi.
    const scratch = privateDir(join(root, 'pi-fixture'));
    checkPiVersion(executable, scratch);
    return { root: scratch, verifier, concurrency, models: [fixtureModel],
      backend: { adapter: 'pi', executable, fixture: startFixture } };
  }
  const models = (process.env.RELAY_MODELS ?? '').split(',');
  if (models.some(id => !allowedModelId(id))) {
    throw new Error('Set RELAY_PI and an exact provider/model allowlist.');
  }
  checkPiVersion(executable, root);
  return { root, verifier, concurrency, backend: { adapter: 'pi', executable }, models };
}
