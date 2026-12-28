import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { ProjectRegistry } from '../src/projects.ts';
import { temporary } from './helpers.ts';

// Owner side is test-only. No existing checkout, real identity or Git configuration.
export function git(cwd: string, ...args: string[]) {
  return execFileSync('/usr/bin/git', args, { cwd, timeout: 5000, maxBuffer: 4 << 20,
    stdio: ['ignore', 'pipe', 'ignore'], env: {
      PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
      GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    } });
}

export function setup(t: TestContext, format = 'sha256') {
  return syntheticProject(temporary(t), format);
}

export function syntheticProject(root: string, format = 'sha256') {
  const source = join(root, 'desktop');
  const state = join(root, 'service');
  mkdirSync(state, { mode: 0o700 });
  const registry = new ProjectRegistry(state);
  const id = 'example';
  const branch = 'main';
  const repo = join(state, 'projects', id, 'repo.git');
  const bundle = join(state, 'incoming', id + '.bundle');
  git(root, 'init', '--quiet', '--template=', '--initial-branch=main', `--object-format=${format}`, source);
  const src = (...args: string[]) => git(source, ...args);
  mkdirSync(join(source, 'src'));
  writeFileSync(join(source, 'src/number'), '21');
  writeFileSync(join(source, 'src/executable'), 'not a command', { mode: 0o700 });
  writeFileSync(join(source, 'empty'), '');
  writeFileSync(join(source, 'binary é'), Buffer.from([0, 255, 10, 0]));
  writeFileSync(join(source, '.gitignore'), 'ignored\n');
  writeFileSync(join(source, '.gitattributes'), 'src/number export-ignore filter=fixture\n');
  src('add', '--all');
  src('commit', '-qm', 'base');
  const commit = src('rev-parse', 'HEAD').toString().trim();
  function send(...refs: string[]) {
    const bytes = src('bundle', 'create', '-', ...(refs.length ? refs : ['refs/heads/main']));
    writeFileSync(bundle, bytes, { mode: 0o600 });
  }
  return { source, state, registry, id, branch, repo, bundle, src, commit, send, approval: { id, branch, commit } };
}

// Include the index, objects, refs, config and reflogs as well as working files.
export function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    return [name, stat.ino, stat.nlink, stat.mode, stat.mtimeMs, stat.isFile() ? readFileSync(path) : null];
  });
}
