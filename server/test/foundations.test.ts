import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { privateDir } from '../src/config.ts';
import { jsonLines } from '../src/jsonl.ts';
import { Store } from '../src/store.ts';
import { workspace } from '../src/workspace.ts';
import { spec, temporary } from './helpers.ts';

test('RPC framing: split codepoints, literal separators, partial and oversized records', () => {
  const result: unknown[] = [];
  const read = jsonLines(row => result.push(row));
  const row = { type: 'message', text: 'test\u2028😀\u2029' };
  const json = JSON.stringify(row);
  for (const byte of Buffer.from(json + '\r\n' + json)) read(Buffer.from([byte]));
  assert.deepEqual(result, [row]);
  read(Buffer.from('\n' + json + '\n'));
  assert.deepEqual(result, [row, row, row]);
  const limited = jsonLines(() => {}, 10);
  limited(Buffer.alloc(9));
  assert.throws(() => limited(Buffer.alloc(2)), /Oversized/);
  assert.throws(() => read(Buffer.from([0xff, 10])));
});

test('migration, exclusive owner, crash recovery, bounded pages and durable deduplication', t => {
  const root = temporary(t);
  const store = new Store(root);
  const key = randomUUID();
  const a = store.enqueue(key, 'request', spec);
  const b = store.enqueue(randomUUID(), 'request 2', spec);
  store.progress(a.id, 'starting');
  store.progress(a.id, 'running');
  for (let i = 0; i < 65; ++i) store.record(a.id, { type: 'message.delta', payload: { text: String(i) } });
  assert.throws(() => new Store(root), /locked/);
  store.close(); // leave both a queued and an active run behind, as after a crash
  const restarted = new Store(root);
  assert.equal(restarted.agent(a.id).state, 'interrupted');
  assert.equal(restarted.agent(b.id).state, 'interrupted');
  assert.equal(restarted.repeat(key, 'request')?.id, a.id);
  const first = restarted.events(a.id, 0);
  assert.equal(first.length, 50);
  const all = first.concat(restarted.events(a.id, first.at(-1)!.seq));
  assert.equal(all.at(-1)?.type, 'run.settled');
  assert.ok(all.every((e, i) => e.seq === i + 1));
  restarted.close();
  const again = new Store(root);
  assert.equal(again.agent(a.id).latestSeq, all.length);
  again.close();
});

test('only server-created scratch Git directories, no traversal or linked workspaces', t => {
  const root = temporary(t);
  const a = workspace(root, randomUUID());
  assert.ok(existsSync(join(a.cwd, '.git/HEAD')));
  assert.ok(existsSync(join(a.cwd, 'README.md')));
  assert.throws(() => workspace(root, '../somewhere'));
  const linked = randomUUID();
  symlinkSync(a.cwd, join(root, 'workspaces', linked));
  assert.throws(() => workspace(root, linked));
  symlinkSync(root, join(root, 'alias'));
  assert.throws(() => privateDir(join(root, 'alias')));
});
