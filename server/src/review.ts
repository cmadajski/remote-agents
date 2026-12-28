// Phase 2E only: two in-memory fixtures, not a Git reader, patch format or secret scanner.
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { Agent } from './domain.ts';

export type ReviewEntry = { path: string; mode: '100644' | '100755'; data: Buffer };
type Exclusion = { path: string; reason: 'secret-name' | 'generated' | 'ignored' };
export type ReviewSource = {
  before: ReviewEntry[];
  after: ReviewEntry[];
  workspaceId: string;
  base: string;
  branch: string;
  tip: string;
  destination: null;
  tests: 'passed' | 'failed' | 'not_run';
  checkpoint: { status: 'verified' | 'incomplete' | 'missing'; id: string | null; timestamp: string | null };
  excluded: Exclusion[];
};

const maxFiles = 50, maxExcluded = 16, maxDiffBytes = 8192, context = 3;
const unsafe = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

function requireValid(ok: boolean): asserts ok {
  if (!ok) throw new Error('Invalid or oversized synthetic review source.');
}

function label(value: string) {
  requireValid(typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    Buffer.byteLength(value) <= 256 && !unsafe.test(value));
}

function checkPath(path: string) {
  label(path);
  const parts = path.split('/');
  requireValid(path === path.normalize('NFKC') && !/[\\:]/.test(path) && parts.length <= 16 &&
    parts.every(p => p && p === p.trim() && !p.endsWith('.') && !/^(?:\.git|git~1)$/i.test(p)));
}

function scope(agent: Agent) {
  const { projectId, executionProfileId, environmentId } = agent;
  requireValid(projectId === 'review-demo' && (executionProfileId === 'demo-read' || executionProfileId === 'demo-write') &&
    (environmentId === 'python-demo' || environmentId === 'assets-demo'));
  checkPath(agent.id);
  requireValid(!agent.id.includes('/') && Buffer.byteLength(agent.id) <= 128);
  label(agent.runId);
  label(agent.modelId);
  label(agent.updatedAt);
  return { projectId, executionProfileId, environmentId };
}

function hash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

// Canonical, unambiguously framed manifests. Include every byte and mode, even for
// unchanged, excluded, non-displayable and partially displayed files.
function treeId(files: ReviewEntry[]) {
  const manifest = files.slice().sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(({ path, mode, data }) => [path, mode, hash(data)]);
  return 'simulated:' + hash(JSON.stringify(manifest));
}

function file(path: string, text: string, mode: ReviewEntry['mode'] = '100644'): ReviewEntry {
  return { path, mode, data: Buffer.from(text) };
}

export function fixtureSource(agent: Agent): ReviewSource {
  const { executionProfileId, environmentId } = scope(agent);
  const read = executionProfileId === 'demo-read';
  const assets = environmentId === 'assets-demo';
  const before = [
    file('README.md', '# Greetings\n\nA small Python demo.\n'),
    file('greeting.py', 'def greet(name):\n    return "Hello " + name\n'),
    file('old-example.txt', 'Hello friend\n'),
  ];
  let after: ReviewEntry[] = before.map(f => ({ ...f, data: Buffer.from(f.data) }));
  const excluded: Exclusion[] = [];
  if (!read && assets) {
    after.push(
      file('assets/README.md', 'Preview colors for the greetings demo.\n'),
      { path: 'assets/icon.bin', mode: '100644', data: Buffer.from([0, 255, 0, 128]) },
      file('assets/palette.txt', Array.from({ length: 400 }, (_, i) => `Demo palette sample ${i}: coral\n`).join('')),
    );
    excluded.push({ path: '.env.local', reason: 'secret-name' }, { path: 'build/preview.png', reason: 'generated' },
      { path: 'notes.local', reason: 'ignored' });
  } else if (!read) {
    after = [
      file('README.md', '# Greetings\n\nA small Python demo.\nBlank names default to friend.\n'),
      file('greeting.py', 'def greet(name):\n    name = name.strip() or "friend"\n    return f"Hello, {name}!"\n'),
      file('hello.py', '#!/usr/bin/env python3\nfrom greeting import greet\n\nprint(greet(""))\n', '100755'),
      file('tests/test_greeting.py', 'from greeting import greet\n\n\ndef test_blank():\n    assert greet(" ") == "Hello, friend!"\n'),
    ];
  }
  const tip = treeId(after);
  return {
    before, after, workspaceId: `demo:${agent.id}`, base: treeId(before), branch: `relay/${agent.id}`, tip, destination: null,
    tests: read ? 'not_run' : assets ? 'failed' : 'passed',
    checkpoint: {
      status: read ? 'missing' : assets ? 'incomplete' : 'verified',
      id: read || assets ? null : 'simulated:' + hash(JSON.stringify([agent.id, agent.runId, tip, agent.updatedAt])),
      timestamp: read ? null : agent.updatedAt,
    },
    excluded,
  };
}

type Budget = { bytes: number; cells: number };
function index(files: ReviewEntry[], budget: Budget) {
  requireValid(Array.isArray(files) && files.length <= maxFiles + maxExcluded);
  const entries = new Map<string, ReviewEntry>();
  for (const entry of files) {
    const { path, mode, data } = entry;
    checkPath(path);
    requireValid(!entries.has(path) && (mode === '100644' || mode === '100755') &&
      Buffer.isBuffer(data) && data.length <= 64 * 1024);
    budget.bytes -= data.length;
    requireValid(budget.bytes >= 0);
    entries.set(path, entry);
  }
  return entries;
}

// More conservative than recovery: check BOTH sides, including tracked deletions.
// Ignore rules here are explicit fixture metadata; no filesystem or Git lookups.
function exclusions(declared: Exclusion[], paths: string[]) {
  requireValid(Array.isArray(declared) && declared.length <= maxExcluded);
  const reasons = new Map<string, Exclusion['reason']>();
  for (const { path, reason } of declared) {
    checkPath(path);
    requireValid(!reasons.has(path) && (reason === 'secret-name' || reason === 'generated' || reason === 'ignored'));
    reasons.set(path, reason);
  }
  const secret = /^(?:\.env(?:\..*|rc)?|\.netrc|\.npmrc|\.ssh|\.aws|\.git-credentials|id_(?:rsa|ed25519|ecdsa)|(?:secrets?|credentials)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;
  const generated = /^(?:node_modules|build|dist|\.cache|\.venv|__pycache__|\.gradle|.*\.pyc)$/i;
  for (const path of paths) {
    if (reasons.has(path)) continue;
    const parts = path.split('/');
    if (parts.some(p => secret.test(p))) reasons.set(path, 'secret-name');
    else if (parts.some(p => generated.test(p))) reasons.set(path, 'generated');
    requireValid(reasons.size <= maxExcluded);
  }
  return [...reasons.keys()].sort().map(path => ({ path, reason: reasons.get(path)! }));
}

function text(data: Buffer) {
  if (!isUtf8(data)) return null;
  const value = data.toString('utf8'); // preserve BOM; never silently strip it
  return unsafe.test(value.replace(/\r?\n|\t/g, '')) ? null : value;
}

type Row = { tag: ' ' | '-' | '+'; line: string };
function render({ tag, line }: Row) {
  // Keep line endings in comparisons. Make CRLF visible without sending raw CR.
  if (line.endsWith('\r\n')) return tag + line.slice(0, -2) + '\n\\ CRLF\n';
  return tag + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n');
}

function hunks(rows: Row[], offset: number, header: string) {
  const ranges: { start: number; end: number }[] = [];
  rows.forEach(({ tag }, i) => {
    if (tag === ' ') return;
    const start = Math.max(0, i - context), end = Math.min(rows.length, i + context + 1);
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  });

  const parts = [header];
  let old = offset, next = offset, cursor = 0;
  for (const { start, end } of ranges) {
    old += start - cursor;
    next += start - cursor;
    const group = rows.slice(start, end);
    const a = group.filter(r => r.tag !== '+').length, b = group.filter(r => r.tag !== '-').length;
    parts.push(`@@ -${a ? old + 1 : old},${a} +${b ? next + 1 : next},${b} @@\n`);
    for (const row of group) parts.push(render(row));
    old += a;
    next += b;
    cursor = end;
  }

  // Preview only whole rows (including newline annotations), never a partial UTF-8 character.
  let bytes = 0;
  for (let i = 0; i < parts.length; i++) {
    bytes += Buffer.byteLength(parts[i]!);
    if (bytes > maxDiffBytes) return { diff: parts.slice(0, i).join(''), truncated: true };
  }
  return { diff: parts.join(''), truncated: false };
}

function changes(path: string, a: ReviewEntry | undefined, b: ReviewEntry | undefined, budget: Budget) {
  const before = a ? text(a.data) : '', after = b ? text(b.data) : '';
  const empty = { additions: 0, deletions: 0, binary: false, truncated: false, diff: '' };
  if (before === null || after === null) return { ...empty, binary: true };
  const modes = !a ? `new file mode ${b!.mode}\n` : !b ? `deleted file mode ${a.mode}\n` :
    a.mode === b.mode ? '' : `old mode ${a.mode}\nnew mode ${b.mode}\n`;
  if (before === after) return { ...empty, diff: modes };
  const header = modes + `--- ${a ? `a/${path}` : '/dev/null'}\n+++ ${b ? `b/${path}` : '/dev/null'}\n`;

  // A byte cap bounds the linear scans (at most 65536 lines per input file).
  // Strip common ends first, keeping only the context needed for display.
  const left = before.match(/[^\n]*\n|[^\n]+$/g) ?? [], right = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let head = 0, tail = 0;
  const shorter = Math.min(left.length, right.length);
  while (head < shorter && left[head] === right[head]) head++;
  while (tail < shorter - head && left.at(-tail - 1) === right.at(-tail - 1)) tail++;
  const m = left.length - head - tail, n = right.length - head - tail;
  const cells = (m + 1) * (n + 1);
  if (m + n > 4096 || cells > budget.cells) {
    // Fall back to a single replacement of the differing span. Its counts are
    // conservative, not a claim of minimality; never approve or display it.
    return { ...empty, additions: n, deletions: m, truncated: true };
  }
  budget.cells -= cells;

  // Bounded longest common subsequence. Intern lines so even long equal lines
  // take a constant-time comparison inside the quadratic portion.
  const ids = new Map<string, number>();
  function intern(line: string) {
    if (!ids.has(line)) ids.set(line, ids.size);
    return ids.get(line)!;
  }
  const x = left.slice(head, head + m).map(intern), y = right.slice(head, head + n).map(intern);
  const score = new Uint16Array(cells), stride = n + 1;
  for (let i = m - 1; i >= 0; --i) {
    for (let j = n - 1; j >= 0; --j) {
      const k = i * stride + j;
      score[k] = x[i] === y[j] ? 1 + score[k + stride + 1]! : Math.max(score[k + stride]!, score[k + 1]!);
    }
  }
  const rows: Row[] = [];
  const offset = Math.max(0, head - context);
  for (let i = offset; i < head; i++) rows.push({ tag: ' ', line: left[i]! });
  let i = 0, j = 0;
  while (i < m || j < n) {
    const k = i * stride + j;
    if (i < m && j < n && x[i] === y[j]) {
      rows.push({ tag: ' ', line: left[head + i++]! });
      j++;
    } else if (i < m && (j === n || score[k + stride]! >= score[k + 1]!)) {
      rows.push({ tag: '-', line: left[head + i++]! });
    } else rows.push({ tag: '+', line: right[head + j++]! });
  }
  for (let i = 0; i < Math.min(context, tail); i++) rows.push({ tag: ' ', line: left[head + m + i]! });
  return { ...empty, additions: n - score[0]!, deletions: m - score[0]!, ...hunks(rows, offset, header) };
}

export function buildReview(agent: Agent, source = fixtureSource(agent)) {
  const binding = scope(agent);
  const { base, branch, tip, workspaceId, tests, destination } = source;
  const simulatedRef = /^simulated:[0-9a-f]{40}([0-9a-f]{24})?$/;
  requireValid(simulatedRef.test(base) && simulatedRef.test(tip));
  label(workspaceId);
  checkPath(branch);
  requireValid(/^relay\/[^/]+$/.test(branch) && destination === null);
  requireValid(tests === 'passed' || tests === 'failed' || tests === 'not_run');
  const { status, id, timestamp } = source.checkpoint;
  requireValid(status === 'verified' || status === 'incomplete' || status === 'missing');
  if (id !== null) label(id);
  if (timestamp !== null) label(timestamp);
  const checkpoint = { status, id, timestamp };

  const { files, additions, deletions, excluded } = compareFiles(source);

  const blockers = [];
  if (!files.length) blockers.push('No changes to review.');
  if (binding.executionProfileId === 'demo-read' && files.length) blockers.push('Read-only profile.');
  if (branch !== `relay/${agent.id}`) blockers.push('Branch does not match this agent.');
  if (agent.state !== 'succeeded') blockers.push('Run did not succeed.');
  if (files.some(f => f.binary)) blockers.push('Binary or unsafe text cannot be reviewed.');
  if (files.some(f => f.truncated)) blockers.push('Diffs are truncated; counts may include whole replaced ranges.');
  if (excluded.length) blockers.push('Some paths are excluded.');
  if (status !== 'verified' || !id || !timestamp) blockers.push('Checkpoint is not verified.');
  if (tests !== 'passed') blockers.push(tests === 'failed' ? 'Simulated tests failed.' : 'Simulated tests were not run.');
  const suggestedMessage = !files.length ? '' : binding.environmentId === 'python-demo'
    ? '[Simulated] Default blank greeting names to friend' : '[Simulated] Add greeting preview assets';
  const snapshot = {
    agentId: agent.id, runId: agent.runId, ...binding, base, branch, tip, destination, synthetic: true as const,
    tests, checkpoint, excluded, suggestedMessage,
    totalFiles: files.length, additions, deletions, canApprove: !blockers.length, blockers, files,
  };
  // Bind the entire public view AND the private inputs, independently of the
  // supplied refs. Hidden edits on the same run must invalidate a decision.
  const revision = hash(JSON.stringify(['review-demo-v1', agent.modelId, agent.state, agent.updatedAt,
    workspaceId, treeId(source.before), treeId(source.after), snapshot]));
  return { ...snapshot, revision };
}

export type ReviewSnapshot = ReturnType<typeof buildReview>;

// Shared renderer only. Publication uses verified Git/checkpoint inputs and a
// separate action-specific revision; the mock view is never an authorization.
export function compareFiles(source: Pick<ReviewSource, 'before' | 'after' | 'excluded'>) {
  const budget = { bytes: 512 * 1024, cells: 2 * 1024 * 1024 };
  const before = index(source.before, budget), after = index(source.after, budget);
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const excluded = exclusions(source.excluded, paths);
  const files = [];
  let additions = 0, deletions = 0;
  for (const path of paths) {
    if (excluded.some(e => path === e.path || path.startsWith(e.path + '/'))) continue;
    const a = before.get(path), b = after.get(path);
    if (a && b && a.mode === b.mode && a.data.equals(b.data)) continue;
    requireValid(files.length < maxFiles);
    const kind: 'added' | 'deleted' | 'modified' = !a ? 'added' : !b ? 'deleted' : 'modified';
    const delta = changes(path, a, b, budget);
    files.push({ path, kind, oldMode: a?.mode ?? null, newMode: b?.mode ?? null, ...delta });
    additions += delta.additions;
    deletions += delta.deletions;
  }
  return { files, additions, deletions, excluded };
}
