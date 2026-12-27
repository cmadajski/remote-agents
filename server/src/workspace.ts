import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { privateDir } from './config.ts';
import { uuid } from './domain.ts';

// The only project in phase 1 is a bundled fixture. Never point Git at an existing checkout.
export function workspace(root: string, id: string) {
  if (!uuid.test(id)) throw new Error('Invalid workspace ID.');
  const work = privateDir(join(root, 'workspaces'));
  const cwd = join(work, id);
  if (!existsSync(cwd)) {
    mkdirSync(cwd, { mode: 0o700 });
    copyFileSync(new URL('../../shared/fixtures/scratch/README.md', import.meta.url), join(cwd, 'README.md'));
    execFileSync('/usr/bin/git', ['init', '--quiet', '--template=', '--initial-branch=main', '.'], {
      cwd, timeout: 3000, stdio: 'ignore', env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  }
  privateDir(cwd);
  const git = join(cwd, '.git');
  if (!lstatSync(git).isDirectory() || lstatSync(git).uid !== process.getuid!() || realpathSync(git) !== git) {
    throw new Error('Invalid scratch checkout.');
  }
  const sessions = privateDir(join(privateDir(join(root, 'sessions')), id));
  const config = privateDir(join(root, 'pi'));
  return { cwd, sessions, config };
}
