// Operator-only integration entry point. Deliberately outside npm test.
import { sandboxProof } from '../src/sandbox.ts';
import { localPodman } from './local-podman.ts';

try {
  if (process.argv.length !== 3) throw new Error('Usage: npm run test:sandbox -- APPROVED_LOCAL_PYTHON_IMAGE_ID');
  const image = process.argv[2]!;
  const local = localPodman(image);
  // Stop before another launch, but allow bounded in-flight calls and cleanup to finish.
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  await sandboxProof(image, local, console.log, stop.signal);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Sandbox proof failed.');
  process.exitCode = 1;
}
