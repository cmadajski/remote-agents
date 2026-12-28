// Operator-only adapter. Never imported by the daemon or offline unit suite.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { probeImageId, type Podman } from '../src/sandbox.ts';

export function localPodman(approvedImage: string): Podman {
  if (approvedImage !== probeImageId) throw new Error('Expected the pinned local image ID.');
  if (!process.getuid?.() || process.getuid() !== process.geteuid!() ||
      readFileSync('/sys/fs/selinux/enforce', 'utf8').trim() !== '1') {
    throw new Error('Run as a regular user with SELinux enforcing.');
  }
  const run = promisify(execFile);
  return async (args, env, input, signal) => {
    const runtime = env.XDG_RUNTIME_DIR!;
    const stat = lstatSync(runtime);
    if (!stat.isDirectory() || realpathSync(runtime) !== runtime || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
      throw new Error('Expected a private user runtime directory.');
    }
    try {
      const result = run('/usr/bin/podman', args, {
        cwd: '/', env, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL', signal,
        maxBuffer: input === undefined ? 65536 : 128 * 1024,
      });
      if (input !== undefined) {
        result.child.stdin!.on('error', () => result.child.kill('SIGKILL'));
        result.child.stdin!.end(input);
      }
      return (await result).stdout.trim();
    } catch {
      // Don't echo command lines, inspection data or arbitrary container diagnostics.
      throw new Error(`Local Podman ${args[2]} failed or exceeded its time/output limit.`);
    }
  };
}
