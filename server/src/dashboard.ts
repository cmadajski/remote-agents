import fs from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.ts';
import type { Terminal } from './domain.ts';
import type { Store } from './store.ts';

type HistoryQuery = { limit?: string; before?: string; state?: Terminal; projectId?: string };
const historyQuery = {
  type: 'object', additionalProperties: false,
  properties: {
    limit: { type: 'string', pattern: '^([1-9]|[1-4][0-9]|50)$' },
    before: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
    state: { enum: ['succeeded', 'failed', 'cancelled', 'interrupted'] },
    projectId: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,47}$' },
  },
};

// Only the aggregate CPU line and the first few memory fields are needed.
async function prefix(path: '/proc/stat' | '/proc/meminfo') {
  const file = await fs.open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(256));
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await file.close(); }
}

async function ticks() {
  const line = /^cpu[ \t]+([0-9 \t]+)\n/.exec(await prefix('/proc/stat'));
  // user, nice, system, idle, iowait, irq, softirq, steal. Guest ticks are already included.
  const fields = line?.[1]?.trim().split(/\s+/).slice(0, 8);
  return fields?.length === 8 ? fields.map(BigInt) : null;
}

async function cpu() {
  const first = await ticks();
  if (!first) return null;
  await pause(100);
  const second = await ticks();
  if (!second) return null;
  const delta = second.map((value, i) => value - first[i]!);
  if (delta.some(value => value < 0n)) return null;
  const total = delta.reduce((sum, value) => sum + value);
  const busy = total - delta[3]! - delta[4]!;
  return total ? Math.round(1000 * Number(busy) / Number(total)) / 10 : null;
}

function space(total: bigint, available: bigint, unit: bigint) {
  const totalBytes = Number(total * unit), availableBytes = Number(available * unit);
  if (unit <= 0n || total <= 0n || available < 0n || available > total ||
      !Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes)) return null;
  return { totalBytes, availableBytes };
}

async function memory() {
  const text = await prefix('/proc/meminfo');
  const total = /^MemTotal:[ \t]+([0-9]+) kB\n/m.exec(text);
  const available = /^MemAvailable:[ \t]+([0-9]+) kB\n/m.exec(text);
  return total && available ? space(BigInt(total[1]!), BigInt(available[1]!), 1024n) : null;
}

async function disk(root: string) {
  const { blocks, bavail, bsize } = await fs.statfs(root, { bigint: true });
  return space(blocks, bavail, bsize);
}

export function dashboard(app: FastifyInstance, store: Store, config: Config) {
  app.get<{ Querystring: HistoryQuery }>('/api/v1/history', {
    schema: { querystring: historyQuery },
  }, async ({ query: { limit, before, state, projectId } }) =>
    store.history(Number(limit ?? 25), before === undefined ? undefined : BigInt(before), state, projectId));

  app.get('/api/v1/host', {
    schema: { querystring: { type: 'object', properties: {}, additionalProperties: false } },
  }, async () => {
    const [cpuPercent, ram, storage] = process.platform === 'linux' ? await Promise.all([
      cpu().catch(() => null), memory().catch(() => null), disk(config.root).catch(() => null),
    ]) : [null, null, null];
    const adapter = config.backend.adapter;
    return {
      sampledAt: new Date().toISOString(), adapter, piVersion: adapter === 'pi' ? '1.9.0' : null,
      ...store.workerCounts(), capacity: config.concurrency, cpuPercent, memory: ram, disk: storage,
    };
  });
}
