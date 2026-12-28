// JVM integration test only. Carry actual OkHttp requests to Fastify.inject
// over stdin/stdout. Optional Pi mode uses a scripted loopback provider only.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from '../src/api.ts';
import { digest } from '../src/config.ts';
import { uuid } from '../src/domain.ts';
import { codingPublication } from './coding-publication.ts';
import { inputScript } from './input-script.ts';
import { fixtureStreams } from './fixture-streams.ts';
import { rejectFirstPush } from './publication-rejection.ts';

process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), 'relay-publication-jvm-'));
let app: Awaited<ReturnType<typeof createServer>> | undefined;
let input: Awaited<ReturnType<typeof inputScript>> | undefined;
let streams: ReturnType<typeof fixtureStreams> | undefined;
const reject = process.argv[2] === '--reject-first-push';
let rejection: ReturnType<typeof rejectFirstPush> | undefined;
let sequence = 0;
try {
  for await (const line of createInterface({ input: process.stdin })) {
    if (!app) {
      if (!uuid.test(line)) throw new Error('Test handshake required.');
      const pi = process.env.RELAY_CODING_E2E_PI;
      const station = process.env.RELAY_INPUT_E2E_PI;
      if (reject && (pi !== undefined || station !== undefined)) throw new Error('Rejection requires the standalone Git mock.');
      if (pi !== undefined && station !== undefined) throw new Error('Choose one scripted fixture.');
      if (station !== undefined) input = await inputScript(root, station);
      const script = pi === undefined ? input?.script : codingPublication(root, pi).coding;
      app = await createServer({ root, verifier: digest(line), models: ['mock/fixture'], concurrency: 1,
        backend: script ? { adapter: 'mock' } : { adapter: 'mock', publicationFixture: true } }, 1, script);
      // One test host per process. Only the station or the standalone local Git
      // mock uses injected streams; the scripted coding test stays REST-only.
      if (input || !script) streams = fixtureStreams(app);
      continue;
    }
    const { id, method, path, auth, key, runId, payload, stream } = JSON.parse(line);
    if (id !== ++sequence) throw new Error('Out of order test command.');
    const reply = (status: number, body: string | string[] = '') => {
      process.stdout.write(JSON.stringify({ id, status, body }) + '\n');
    };
    if (streams && method === 'OPEN') {
      reply(await streams.open(id, path, auth));
      continue;
    }
    if (streams && method === 'DRAIN') {
      const frames = streams.drain(stream);
      reply(frames ? 200 : 410, frames);
      continue;
    }
    if (streams && method === 'CLOSE') {
      streams.close(stream);
      reply(204);
      continue;
    }
    if (!['GET', 'POST'].includes(method) || !path.startsWith('/api/v1/')) throw new Error('Unexpected test route.');
    const result = await app.inject({ method, url: path, payload,
      headers: { authorization: auth, ...(key ? { 'idempotency-key': key } : {}),
        ...(runId ? { 'x-relay-run-id': runId } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) } });
    if (reject && method === 'POST' && result.statusCode === 200) {
      if (!rejection && path.endsWith('/publication/preview')) rejection = rejectFirstPush(root, result.json());
      if (rejection && path === rejection.confirmPath) rejection.inspect(result.json());
    }
    reply(result.statusCode, result.payload);
  }
  if (reject && !rejection) throw new Error('Missing rejection preview.');
  rejection?.verify();
} finally {
  try {
    streams?.shutdown();
    await app?.close();
    input?.verify();
  } finally {
    input?.close();
    rmSync(root, { recursive: true }); // only our mkdtemp fixture
  }
}
