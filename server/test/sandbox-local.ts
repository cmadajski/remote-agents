// Operator-only integration entry point. Deliberately outside npm test.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { sandboxProof, type Podman } from '../src/sandbox.ts';

const run = promisify(execFile);
const local: Podman = async (args, env) => {
  const runtime = env.XDG_RUNTIME_DIR!;
  const stat = lstatSync(runtime);
  if (!stat.isDirectory() || realpathSync(runtime) !== runtime || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
    throw new Error('Expected a private user runtime directory.');
  }
  try {
    const { stdout } = await run('/usr/bin/podman', args, {
      cwd: '/', env, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
    return stdout.trim();
  } catch {
    // Don't echo the command, inspection data or arbitrary container diagnostics.
    throw new Error(`Local Podman ${args[2]} failed or exceeded its time/output limit.`);
  }
};

try {
  if (process.argv.length !== 3) throw new Error('Usage: npm run test:sandbox -- APPROVED_LOCAL_PYTHON_IMAGE_ID');
  if (!process.getuid?.() || process.getuid() !== process.geteuid!() ||
      readFileSync('/sys/fs/selinux/enforce', 'utf8').trim() !== '1') {
    throw new Error('Run as a regular user with SELinux enforcing.');
  }
  // Stop before another launch, but allow bounded in-flight calls and cleanup to finish.
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  await sandboxProof(process.argv[2]!, local, console.log, stop.signal);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Sandbox proof failed.');
  process.exitCode = 1;
}
