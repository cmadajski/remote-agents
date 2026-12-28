import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent } from '../src/domain.ts';
import { buildReview, fixtureSource, type ReviewEntry, type ReviewSnapshot, type ReviewSource } from '../src/review.ts';

const agent: Agent = {
  id: 'agent-a', runId: 'run-1', state: 'succeeded', modelId: 'test/model', projectId: 'review-demo',
  environmentId: 'python-demo', executionProfileId: 'demo-write', title: 'PRIVATE PROMPT',
  createdAt: 'start', updatedAt: 'settled', latestSeq: 7,
};
function file(path: string, data: string | Buffer, mode: ReviewEntry['mode'] = '100644'): ReviewEntry {
  return { path, data: Buffer.from(data), mode };
}
function source(before: ReviewEntry[], after: ReviewEntry[]): ReviewSource {
  return { ...fixtureSource(agent), before, after };
}
function pair(before: string, after: string) {
  return buildReview(agent, source([file('a', before)], [file('a', after)])).files[0]!;
}
function blocked(review: ReviewSnapshot, why: RegExp) {
  assert.equal(review.canApprove, false);
  assert.match(review.blockers.join(' '), why);
}

test('simulated write fixture: exact public shape, deterministic IDs, no prompt or private fields', () => {
  const review = buildReview(agent);
  assert.deepEqual(Object.keys(review).sort(), [
    'agentId', 'runId', 'revision', 'projectId', 'environmentId', 'executionProfileId', 'base', 'branch', 'tip',
    'destination', 'synthetic', 'tests', 'checkpoint', 'excluded', 'suggestedMessage', 'totalFiles', 'additions',
    'deletions', 'canApprove', 'blockers', 'files',
  ].sort());
  assert.equal(review.synthetic, true);
  assert.equal(review.destination, null);
  assert.equal(review.branch, 'relay/agent-a');
  assert.match(review.revision, /^[a-f0-9]{64}$/);
  assert.equal(review.tests, 'passed');
  assert.equal(review.checkpoint.status, 'verified');
  assert.equal(review.checkpoint.timestamp, agent.updatedAt);
  for (const ref of [review.base, review.tip, review.checkpoint.id!]) assert.match(ref, /^simulated:[a-f0-9]{64}$/);
  assert.notEqual(review.base, review.tip);
  assert.deepEqual(review.excluded, []);
  assert.ok(review.canApprove);
  assert.deepEqual(review.blockers, []);
  assert.equal(review.totalFiles, review.files.length);
  assert.ok(review.totalFiles >= 4);
  assert.deepEqual(new Set(review.files.map(f => f.kind)), new Set(['added', 'modified', 'deleted']));
  for (const f of review.files) {
    assert.deepEqual(Object.keys(f).sort(), [
      'path', 'kind', 'oldMode', 'newMode', 'additions', 'deletions', 'binary', 'truncated', 'diff',
    ].sort());
    assert.ok(!f.binary && !f.truncated && f.diff.includes('@@'));
  }
  for (const key of ['additions', 'deletions'] as const) {
    assert.equal(review[key], review.files.reduce((n, f) => n + f[key], 0));
  }
  assert.match(review.suggestedMessage, /simulated/i);
  assert.ok(!JSON.stringify(review).includes(agent.title));
  assert.deepEqual(buildReview({ ...agent, title: 'different prompt' }), review);
  const next = buildReview({ ...agent, runId: 'run-2' });
  assert.notEqual(next.checkpoint.id, review.checkpoint.id);
  assert.notEqual(next.revision, review.revision);
  assert.equal(next.base, review.base);
  assert.equal(next.tip, review.tip);
});

test('both read-only environments are empty; the assets write fixture demonstrates the blocked states', () => {
  for (const environmentId of ['python-demo', 'assets-demo']) {
    const read = buildReview({ ...agent, executionProfileId: 'demo-read', environmentId });
    assert.equal(read.tests, 'not_run');
    assert.equal(read.base, read.tip);
    assert.deepEqual([read.totalFiles, read.additions, read.deletions, read.suggestedMessage], [0, 0, 0, '']);
    assert.deepEqual(read.files, []);
    assert.deepEqual(read.excluded, []);
    blocked(read, /no changes/i);
  }
  const assets = buildReview({ ...agent, environmentId: 'assets-demo' });
  assert.equal(assets.tests, 'failed');
  assert.deepEqual(assets.checkpoint, { status: 'incomplete', id: null, timestamp: agent.updatedAt });
  assert.deepEqual(assets.excluded.map(e => e.reason).sort(), ['generated', 'ignored', 'secret-name']);
  assert.ok(assets.files.some(f => f.binary && !f.diff));
  assert.ok(assets.files.some(f => f.truncated && f.diff.includes('+Demo palette sample')));
  assert.ok(assets.files.every(f => Buffer.byteLength(f.diff) <= 8192));
  for (const why of [/binary/i, /truncated/i, /excluded/i, /checkpoint/i, /tests failed/i]) blocked(assets, why);
});

test('compact unified hunks use three lines of context and independent old/new coordinates', () => {
  const lines = Array.from({ length: 22 }, (_, i) => `L${i + 1}\n`);
  const changed = lines.slice();
  changed.splice(4, 0, 'first\n', 'second\n');
  changed.splice(18, 1, 'updated\n');
  const delta = pair(lines.join(''), changed.join(''));
  assert.equal(delta.additions, 3);
  assert.equal(delta.deletions, 1);
  assert.equal(delta.diff, '--- a/a\n+++ b/a\n' +
    '@@ -2,6 +2,8 @@\n L2\n L3\n L4\n+first\n+second\n L5\n L6\n L7\n' +
    '@@ -14,7 +16,7 @@\n L14\n L15\n L16\n-L17\n+updated\n L18\n L19\n L20\n');
  for (const gap of [0, 1, 6, 7]) {
    const middle = 'common\n'.repeat(gap);
    const f = pair(`a\n${middle}b\n`, `x\n${middle}y\n`);
    assert.deepEqual([f.deletions, f.additions], [2, 2]);
    assert.equal(f.diff.match(/^@@ /gm)?.length, gap > 6 ? 2 : 1);
  }
});

test('line equality includes CRLF, LF, blank lines and missing final newline', () => {
  const delta = pair('α\r\nβ', 'α\nβ\n');
  assert.equal(delta.diff, '--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-α\n\\ CRLF\n-β\n\\ No newline at end of file\n+α\n+β\n');
  assert.deepEqual([delta.additions, delta.deletions], [2, 2]);
  assert.equal(pair('a\n\nb\n', 'a\nb\n').diff, '--- a/a\n+++ b/a\n@@ -1,3 +1,2 @@\n a\n-\n b\n');
  assert.equal(pair('', '\n').diff, '--- a/a\n+++ b/a\n@@ -0,0 +1,1 @@\n+\n');
  assert.equal(pair('one\ntwo\n', '').diff, '--- a/a\n+++ b/a\n@@ -1,2 +0,0 @@\n-one\n-two\n');
});

test('creation, removal, empty files, executable-only changes and unchanged files', () => {
  const result = buildReview(agent, source(
    [file('delete', 'gone\n'), file('script', 'hello'), file('same', 'ok')],
    [file('empty', ''), file('add', 'new\n'), file('script', 'hello', '100755'), file('same', 'ok')],
  ));
  assert.deepEqual(result.files.map(f => [f.path, f.kind, f.oldMode, f.newMode]), [
    ['add', 'added', null, '100644'], ['delete', 'deleted', '100644', null],
    ['empty', 'added', null, '100644'], ['script', 'modified', '100644', '100755'],
  ]);
  assert.match(result.files[0]!.diff, /--- \/dev\/null\n\+\+\+ b\/add\n@@ -0,0 \+1,1 @@\n\+new\n/);
  assert.match(result.files[1]!.diff, /--- a\/delete\n\+\+\+ \/dev\/null\n@@ -1,1 \+0,0 @@\n-gone\n/);
  assert.equal(result.files[2]!.diff, 'new file mode 100644\n');
  assert.equal(result.files[3]!.diff, 'old mode 100644\nnew mode 100755\n');
  assert.deepEqual([result.additions, result.deletions], [1, 1]);
});

test('invalid UTF-8 or unsafe controls on either side suppress the whole diff', () => {
  for (const data of [Buffer.from([0xc0, 0xaf]), Buffer.from([0xe2, 0x80]), '\x00', '\x1b[0m', '\r', '\x7f',
    '\u009b', '\ufeff', '\u200b', '\u2028', '\u202e', '\u2066']) {
    const bad = file('text', data), good = file('text', 'DO NOT SHOW');
    for (const src of [source([bad], [good]), source([good], [bad])]) {
      const result = buildReview(agent, src);
      blocked(result, /binary/i);
      assert.deepEqual(result.files[0], {
        path: 'text', kind: 'modified', oldMode: '100644', newMode: '100644',
        binary: true, truncated: false, additions: 0, deletions: 0, diff: '',
      });
      assert.ok(!JSON.stringify(result).includes('DO NOT SHOW'));
    }
  }
});

test('excluded entries, descendants, generated and secret names never contribute diff bytes or counts', () => {
  const src = source(
    [file('cfg/.Env.test', 'PRIVATE1'), file('ignored/data', 'PRIVATE2'), file('other', 'PRIVATE3')],
    [file('ignored/data', 'PRIVATE4'), file('dist/result', 'PRIVATE5'), file('key.PEM', 'PRIVATE6'), file('safe', 'yes\n')],
  );
  src.excluded = [{ path: 'ignored', reason: 'ignored' }, { path: 'other', reason: 'ignored' }];
  Object.assign(src.excluded[0]!, { data: 'PRIVATE7' });
  Object.assign(src.checkpoint, { data: 'PRIVATE8' });
  src.workspaceId = 'PRIVATE9';
  const result = buildReview(agent, src);
  blocked(result, /excluded/i);
  assert.deepEqual(result.files.map(f => f.path), ['safe']);
  assert.deepEqual([result.additions, result.deletions], [1, 0]);
  assert.deepEqual(result.excluded.map(e => e.path), ['cfg/.Env.test', 'dist/result', 'ignored', 'key.PEM', 'other']);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('revision independently binds both full trees, even when the entire public view is unchanged', () => {
  const huge = '🧩\n'.repeat(1800);
  const outside = 'unchanged\n'.repeat(10);
  const changed = outside.replace('unchanged', 'changed');
  const src = source(
    [file('same', 'same'), file('binary', '\x00before'), file('context', outside + 'old'), file('.env', 'old')],
    [file('same', 'same'), file('binary', '\x00after'), file('context', outside + 'new'), file('.env', 'new'),
      file('large', huge + 'HIDDEN')],
  );
  const { revision, ...view } = buildReview(agent, src);
  const large = view.files.find(f => f.path === 'large')!;
  assert.ok(large.truncated && !large.binary);
  assert.equal(large.additions, 1801);
  assert.ok(Buffer.byteLength(large.diff) <= 8192 && large.diff.endsWith('+🧩\n'));
  assert.doesNotMatch(large.diff, /HIDDEN|�/);
  const edits: [ReviewEntry[], ReviewEntry[]][] = [
    [[file('binary', '\x00changed')], []], [[], [file('binary', '\x00changed')]],
    [[file('.env', 'hidden')], []], [[], [file('.env', 'hidden')]], [[], [file('.env', 'new', '100755')]],
    [[file('same', 'same', '100755')], [file('same', 'same', '100755')]],
    [[], [file('large', huge + 'EDITED')]],
    [[file('context', changed + 'old')], [file('context', changed + 'new')]],
  ];
  function replace(entries: ReviewEntry[], edits: ReviewEntry[]) {
    return entries.map(f => edits.find(e => e.path === f.path) ?? f);
  }
  for (const [a, b] of edits) {
    const edited = { ...src, before: replace(src.before, a), after: replace(src.after, b) };
    const { revision: changed, ...same } = buildReview(agent, edited);
    assert.deepEqual(same, view);
    assert.notEqual(changed, revision);
  }
});

test('revision binds scope, run, workspace, independent refs, checkpoint, tests and exclusions, not input order', () => {
  const src = fixtureSource(agent);
  src.excluded = [{ path: 'a', reason: 'ignored' }, { path: 'b', reason: 'generated' }];
  const original = buildReview(agent, src);
  src.before.reverse();
  src.after.reverse();
  src.excluded.reverse();
  assert.deepEqual(buildReview(agent, src), original);
  const scopes: Partial<Agent>[] = [
    { id: 'other' }, { runId: 'other' }, { environmentId: 'assets-demo' }, { executionProfileId: 'demo-read' },
    { updatedAt: 'later' }, { modelId: 'other' },
  ];
  for (const change of scopes) assert.notEqual(buildReview({ ...agent, ...change }, src).revision, original.revision);
  const variants: Partial<ReviewSource>[] = [
    { base: 'simulated:' + '1'.repeat(40), tip: 'simulated:' + '2'.repeat(40) },
    { workspaceId: 'different' }, { base: src.tip }, { tip: src.base }, { branch: 'relay/other' }, { tests: 'failed' },
    { checkpoint: { ...src.checkpoint, id: src.base } }, { checkpoint: { ...src.checkpoint, timestamp: 'later' } },
    { checkpoint: { ...src.checkpoint, status: 'incomplete' } }, { excluded: [] },
    { excluded: [{ path: 'a', reason: 'ignored' }, { path: 'b', reason: 'ignored' }] },
  ];
  for (const change of variants) assert.notEqual(buildReview(agent, { ...src, ...change }).revision, original.revision);
});

test('approval requires passing tests and a complete, verified checkpoint even for otherwise reviewable changes', () => {
  const src = fixtureSource(agent);
  for (const tests of ['failed', 'not_run'] as const) blocked(buildReview(agent, { ...src, tests }), /tests/i);
  for (const gap of [{ status: 'missing' }, { status: 'incomplete' }, { id: null }, { timestamp: null }] as const) {
    blocked(buildReview(agent, { ...src, checkpoint: { ...src.checkpoint, ...gap } }), /checkpoint/i);
  }
  blocked(buildReview(agent, source([], [])), /no changes/i);
  blocked(buildReview({ ...agent, state: 'interrupted' }, src), /run/i);
  blocked(buildReview({ ...agent, executionProfileId: 'demo-read' }, src), /read-only/i);
});

test('bounds hold on single large rows, many lines, and a shared quadratic-work budget', () => {
  const large = buildReview(agent, source([], [file('many', '\n'.repeat(65536)), file('wide', 'x'.repeat(65536))]));
  assert.deepEqual(large.files.map(f => f.additions), [65536, 1]);
  assert.ok(large.files.every(f => f.truncated && Buffer.byteLength(f.diff) <= 8192));
  blocked(large, /truncated/i);
  const prefix = 'x\n'.repeat(30000);
  assert.equal(pair(prefix + 'a', prefix + 'b').truncated, false);
  const work = buildReview(agent, source(
    [file('b', 'a\n'.repeat(1024)), file('a', 'a\n'.repeat(1024))],
    [file('b', 'b\n'.repeat(1024)), file('a', 'b\n'.repeat(1024))],
  ));
  assert.deepEqual(work.files.map(f => [f.path, f.truncated]), [['a', false], ['b', true]]);
  assert.deepEqual([work.additions, work.deletions], [2048, 2048]);
  blocked(work, /truncated/i);
});

test('unsafe paths and display metadata fail closed before inclusion or exclusion', () => {
  for (const path of ['', '/root', 'foo/', 'a//b', '.', '..', 'a/../b', './file', '.git', 'x/.GiT/config', 'x/.git./a',
    'C:/file', '..\\file', 'a\0', 'a\nb', 'a\t', 'a\u202e', 'a\u200b', 'a\ud800', 'α'.repeat(129), 'x/'.repeat(16) + 'a']) {
    assert.throws(() => buildReview(agent, source([], [file(path, '')])), /Invalid/);
    assert.throws(() => buildReview(agent, { ...source([], []), excluded: [{ path, reason: 'ignored' }] }), /Invalid/);
  }
  const src = fixtureSource(agent);
  for (const variant of [{ projectId: 'scratch' }, { executionProfileId: 'other' }, { environmentId: null },
    { environmentId: 'other' }, { id: '../a' }, { runId: 'unsafe\n' }, { updatedAt: '\u202e' }]) {
    assert.throws(() => buildReview({ ...agent, ...variant }, src), /Invalid/);
  }
  for (const variant of [{ destination: 'elsewhere' }, { tests: 'ok' }, { base: 'bad\n' }, { tip: 'bad\x1b' },
    { branch: 'relay/../x' }, { checkpoint: { ...src.checkpoint, id: '\x00' } },
    { excluded: [{ path: 'ignored', reason: 'private bytes' }] }, { after: [{ ...file('link', 'x'), mode: '120000' }] }]) {
    assert.throws(() => buildReview(agent, { ...src, ...variant } as ReviewSource), /Invalid/);
  }
});

test('hard source caps reject oversized and duplicate inputs rather than silently dropping paths', () => {
  const entries = Array.from({ length: 50 }, (_, i) => file(`f${i}`, 'x'));
  const src = source([], entries);
  src.excluded = Array.from({ length: 16 }, (_, i) => ({ path: `ignored${i}`, reason: 'ignored' }));
  const review = buildReview(agent, src);
  assert.equal(review.totalFiles, 50);
  assert.equal(review.excluded.length, 16);
  assert.throws(() => buildReview(agent, { ...src, after: [...entries, file('extra', '')] }), /oversized/);
  assert.throws(() => buildReview(agent, { ...src, after: [file('.env', '')] }), /oversized/);
  assert.throws(() => buildReview(agent, { ...src, excluded: [...src.excluded, { path: 'more', reason: 'ignored' }] }), /oversized/);
  assert.throws(() => buildReview(agent, source([file('a', ''), file('a', '')], [])), /Invalid/);
  assert.throws(() => buildReview(agent, source([], [file('a', Buffer.alloc(65537))])), /oversized/);
  const big = Array.from({ length: 5 }, (_, i) => file(`p${i}`, Buffer.alloc(65536)));
  assert.throws(() => buildReview(agent, source(big, big)), /oversized/);
});
