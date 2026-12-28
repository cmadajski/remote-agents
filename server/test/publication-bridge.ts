// JVM integration test only. Carry actual OkHttp requests to Fastify.inject
// over stdin/stdout. No listener, networking, persistent state or user config.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from '../src/api.ts';
import { digest } from '../src/config.ts';
import { uuid } from '../src/domain.ts';

process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), 'relay-publication-jvm-'));
let app: Awaited<ReturnType<typeof createServer>> | undefined;
try {
  for await (const line of createInterface({ input: process.stdin })) {
    if (!app) {
      if (!uuid.test(line)) throw new Error('Test handshake required.');
      app = await createServer({ root, verifier: digest(line), models: ['mock/fixture'], concurrency: 1,
        backend: { adapter: 'mock', publicationFixture: true } }, 1);
      continue;
    }
    const { method, path, auth, key, payload } = JSON.parse(line);
    if (!['GET', 'POST'].includes(method) || !path.startsWith('/api/v1/')) throw new Error('Unexpected test route.');
    const result = await app.inject({ method, url: path, payload,
      headers: { authorization: auth, ...(key ? { 'idempotency-key': key } : {}),
        ...(payload ? { 'content-type': 'application/json' } : {}) } });
    process.stdout.write(JSON.stringify({ status: result.statusCode, body: result.payload }) + '\n');
  }
} finally {
  await app?.close();
  rmSync(root, { recursive: true }); // only our mkdtemp fixture
}
