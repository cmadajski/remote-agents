// Trusted host-side Git for synthetic fixtures. cwd is always our private bare
// repository, never the exporter, a workspace, or a directory from a request.
import childProcess from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { uuid } from './domain.ts';
import type { TreeFile } from './project-files.ts';

export type Base = { branch: string; commit: string };
export const limits = { bundle: 8 << 20, files: 512, file: 1 << 20, total: 8 << 20, depth: 16 };

// Both endpoints are created here. Pin the entire repo configuration, including
// receiver-side hook and ref policy; never merge in an existing config or remote.
function bareConfig(format: 'sha1' | 'sha256') {
  return `[core]
\trepositoryformatversion = ${format === 'sha1' ? 0 : 1}
\tbare = true
\tfilemode = true
\thooksPath = /dev/null
[receive]
\tdenyNonFastForwards = true
\tdenyDeletes = true
\tautoGC = false
[transfer]
\tfsckObjects = true
${format === 'sha256' ? '[extensions]\n\tobjectformat = sha256\n' : ''}`;
}

function exactFile(repo: string, name: string, expected: string) {
  const path = join(repo, name);
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!() || (info.mode & 0o022) ||
      info.size !== expected.length || !readFileSync(path).equals(Buffer.from(expected))) {
    throw new Error('Unexpected private Git metadata.');
  }
}

// Private, quiescent fixture metadata only. Check before Git can parse local
// config (including include directives and URL rewriting) on either side.
export function verifyBare(repo: string, base: Base) {
  exactFile(repo, 'config', bareConfig(objectFormat(base)));
  exactFile(repo, 'HEAD', `ref: refs/heads/${base.branch}\n`);
  for (const name of ['objects', 'objects/info', 'objects/pack', 'info', 'refs', 'refs/heads', 'refs/heads/relay']) {
    const info = lstatSync(join(repo, name), { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('Unexpected Git directory.');
  }
  for (const name of ['.git', 'objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'shallow', 'commondir']) {
    if (lstatSync(join(repo, name), { throwIfNoEntry: false })) throw new Error('Unexpected Git indirection.');
  }
}

export class TransportUncertain extends Error {}

function git(cwd: string, args: string[], input?: Buffer, workTree?: string) {
  const result = childProcess.spawnSync('/usr/bin/git', ['--git-dir=.', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0', ...(workTree ? [`--work-tree=${workTree}`] : []), ...args], {
    cwd, input, timeout: 10_000, maxBuffer: limits.total + (128 << 10),
    env: { PATH: '/usr/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: args[0] === 'push' ? 'file' : '',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (args[0] === 'push' && (result.error || result.signal)) {
    // The receiver may still be running. A momentary read of the old tip is
    // not evidence of rejection. Keep the durable lock for offline inspection.
    throw new TransportUncertain('Remote status unknown. Verify receiver quiescence offline.');
  }
  const ignore = args[0] === 'check-ignore';
  // check-ignore exits 1 for no matches. Don't silently accept unreadable ignore rules.
  if (result.error || (ignore && result.stderr.length) ||
      (result.status !== 0 && !(ignore && result.status === 1 && !result.stdout.length))) {
    throw new Error(`Local Git ${args[0]} failed.`); // never forward diagnostics
  }
  return result.stdout;
}

// Only after validating the entire quiescent tree. Prefix literal paths so a
// leading colon cannot introduce pathspec magic. Never build a workspace index.
export function ignoredPaths(repo: string, files: string, paths: string[]) {
  if (!paths.length) return new Set<string>();
  const input = Buffer.from(paths.map(path => `./${path}\0`).join(''));
  const result = git(repo, ['check-ignore', '--no-index', '-z', '--stdin'], input, files);
  const matches = result.toString().split('\0');
  if (matches.pop() !== '' || matches.some(p => !p.startsWith('./') || !paths.includes(p.slice(2)))) {
    throw new Error('Unexpected Git ignore output.');
  }
  return new Set(matches.map(path => path.slice(2)));
}

export function objectFormat({ branch, commit }: Base) {
  if (typeof branch !== 'string' || branch.length > 128 || branch.includes('..') ||
      /^(HEAD$|relay(?:\/|$))/i.test(branch) || branch.split('/').some(part =>
        !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) || part.endsWith('.') || part.endsWith('.lock'))) {
    throw new Error('Invalid base branch.');
  }
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || /^0+$/.test(commit)) {
    throw new Error('Approve a full base commit first.');
  }
  return commit.length === 64 ? 'sha256' : 'sha1';
}

export function checkPath(path: string) {
  const parts = path.split('/');
  if (parts.length > limits.depth || Buffer.byteLength(path) > 1024 || /[\\\x00-\x1f\x7f]/.test(path) ||
      parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git' || Buffer.byteLength(p) > 255)) {
    throw new Error('Unsafe project path.');
  }
}

// NUL framing and strict UTF-8 avoid splitting or silently changing a filename.
// Reject symlinks and gitlinks, not just links that appear to escape today.
function manifest(repo: string, commit: string) {
  // --format=%(path) still quotes non-ASCII bytes in Git 2.56, even with -z.
  const bytes = git(repo, ['ls-tree', '-rzl', '--full-tree', commit]);
  const rows = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0');
  if (rows.pop() !== '' || rows.length > limits.files) throw new Error('Invalid or oversized project tree.');
  let total = 0;
  return rows.map(row => {
    const match = /^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/s.exec(row);
    if (!match || match[2]!.length !== commit.length) throw new Error('Only regular Git files are supported.');
    const path = match[4]!;
    checkPath(path);
    const size = Number(match[3]);
    total += size;
    if (size > limits.file || total > limits.total) throw new Error('Project exceeds fixture limits.');
    return { path, size, id: match[2]!, mode: match[1] === '100755' ? 0o700 : 0o600 };
  });
}

export function createBranch(repo: string, branch: string, commit: string) {
  // Empty expected old value: atomically create, never move an existing ref.
  git(repo, ['update-ref', '--no-deref', `refs/heads/${branch}`, commit, '']);
}

export function verifyBranch(repo: string, branch: string, commit: string) {
  // A symbolic alias to the base also resolves to the right commit, but would
  // not be an independent agent branch.
  const ref = `refs/heads/${branch}`;
  const result = git(repo, ['for-each-ref', '--format=%(refname) %(objecttype) %(objectname):%(symref)', ref]);
  if (result.toString() !== `${ref} commit ${commit}:\n`) throw new Error('Missing or changed Git branch.');
}

function initialize(repo: string, branch: string, format: 'sha1' | 'sha256') {
  if (!lstatSync(repo).isDirectory() || readdirSync(repo).length) throw new Error('Expected a fresh Git directory.');
  git(repo, ['init', '--quiet', '--bare', '--template=', `--initial-branch=${branch}`, `--object-format=${format}`, '.']);
  // A new, unpublished, template-free bare repository owned solely by this library.
  writeFileSync(join(repo, 'config'), bareConfig(format), { flush: true });
}

// Fixed seed, no desktop checkout, caller-selected files, refs or identity.
// Only used by the separate local publication fixture when first provisioned.
export const greetingCommit = '0104a4a41dbc9502f9fc1ce7b3a96984e28a2f5400cc0eb126363f083e73df2e';
export function greetingBundle(repo: string) {
  const branch = 'main';
  initialize(repo, branch, 'sha256');
  const files = [
    { path: 'README.md', data: Buffer.from('# Greetings\n\nA disposable local Git example.\n'), mode: 0o600 },
    { path: 'greeting.txt', data: Buffer.from('Hello!\n'), mode: 0o600 },
    { path: 'old.txt', data: Buffer.from('Old greeting\n'), mode: 0o600 },
  ];
  const tree = writeTree(repo, files, 64);
  const identity = 'Relay Fixture <fixture@example.invalid> 1700000000 +0000';
  const commit = object(repo, 'commit', Buffer.from(`tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nGreetings base\n`), 64);
  verifyBare(repo, { branch, commit });
  createBranch(repo, branch, commit);
  return { branch, commit, bundle: git(repo, ['bundle', 'create', '-', 'refs/heads/main']) };
}

export function importBundle(repo: string, base: Base, bundle: Buffer) {
  initialize(repo, base.branch, objectFormat(base));
  verifyBare(repo, base);
  // No paths, refspecs or remote helpers. Read one immutable in-memory copy from
  // stdin. A fresh empty repo cannot satisfy incremental bundle prerequisites.
  const heads = git(repo, ['bundle', 'unbundle', '-'], bundle);
  if (heads.toString() !== `${base.commit} refs/heads/${base.branch}\n` ||
      git(repo, ['cat-file', '-t', base.commit]).toString() !== 'commit\n') {
    throw new Error('Expected only the approved branch and commit.');
  }
  createBranch(repo, base.branch, base.commit);
  if (git(repo, ['fsck', '--strict', '--no-reflogs', '--unreachable', '--no-progress']).length) {
    throw new Error('Unexpected objects in export.');
  }
  manifest(repo, base.commit);
}

// Extract raw blobs, not a checkout or archive: no filters, export-ignore,
// substitutions, LFS retrieval, hooks, index, .git pointer or hard links.
export function baseFiles(repo: string, commit: string) {
  const entries = manifest(repo, commit);
  if (!entries.length) return [];
  const files = [];
  const data = git(repo, ['cat-file', '--batch'], Buffer.from(entries.map(e => e.id + '\n').join('')));
  let offset = 0;
  for (const { path, mode, size, id } of entries) {
    const header = Buffer.from(`${id} blob ${size}\n`);
    const start = offset + header.length;
    const end = start + size;
    if (!data.subarray(offset, start).equals(header) || data[end] !== 10) throw new Error('Invalid Git blob.');
    files.push({ path, mode, data: data.subarray(start, end) });
    offset = end + 1;
  }
  if (offset !== data.length) throw new Error('Unexpected Git output.');
  return files;
}

// Phase 2F: trusted host plumbing only. No index, work tree, pathspec,
// attributes/filters, hooks, signing helper or inherited user identity.
function oid(value: string, length: number) {
  if (value.length !== length || !/^[a-f0-9]+$/.test(value)) throw new Error('Invalid Git object ID.');
  return value;
}

function agentRef(agent: string) {
  if (!uuid.test(agent) || agent !== agent.toLowerCase()) throw new Error('Invalid publication branch.');
  return `refs/heads/relay/${agent}`;
}

export function fixtureTip(repo: string, base: Base, agent: string) {
  verifyBare(repo, base);
  verifyBranch(repo, base.branch, base.commit);
  const ref = agentRef(agent);
  const raw = git(repo, ['for-each-ref', '--format=%(refname) %(objecttype) %(objectname):%(symref)', ref]);
  const loose = lstatSync(join(repo, ref), { throwIfNoEntry: false });
  if (!raw.length && !loose) return null;
  const match = /^refs\/heads\/relay\/[a-f0-9-]+ commit ([a-f0-9]+):\n$/.exec(raw.toString());
  if (!match || !raw.toString().startsWith(ref + ' ')) throw new Error('Unexpected Git branch.');
  const tip = oid(match[1]!, base.commit.length);
  if (loose) exactFile(repo, ref, `${tip}\n`); // also reject dangling symlinks and aliases
  return tip;
}

function object(repo: string, type: 'blob' | 'commit', data: Buffer, length: number) {
  return oid(git(repo, ['hash-object', '--no-filters', '-w', '-t', type, '--stdin'], data).toString().trim(), length);
}

// mktree sorts entries in Git order. Supply only raw blob IDs and recursively
// constructed subtrees; even a name starting with '-' never becomes an argument.
function writeTree(repo: string, entries: TreeFile[], length: number): string {
  const rows: string[] = [];
  const children = new Map<string, TreeFile[]>();
  for (const file of entries) {
    const slash = file.path.indexOf('/');
    if (slash < 0) {
      const id = object(repo, 'blob', file.data, length);
      rows.push(`${file.mode === 0o700 ? '100755' : '100644'} blob ${id}\t${file.path}\0`);
    } else {
      const dir = file.path.slice(0, slash);
      if (!children.has(dir)) children.set(dir, []);
      children.get(dir)!.push({ ...file, path: file.path.slice(slash + 1) });
    }
  }
  for (const [name, files] of children) rows.push(`040000 tree ${writeTree(repo, files, length)}\t${name}\0`);
  return oid(git(repo, ['mktree', '-z'], Buffer.from(rows.join(''))).toString().trim(), length);
}

export type Commit = { id: string; parent: string; tree: string; message: string; timestamp: string };

function commitBytes({ tree, parent, message, timestamp }: Omit<Commit, 'id'>) {
  const identity = `Relay Fixture <fixture@example.invalid> ${Math.floor(Date.parse(timestamp) / 1000)} +0000`;
  const body = message.endsWith('\n') ? message : message + '\n';
  return Buffer.from(`tree ${tree}\nparent ${parent}\nauthor ${identity}\ncommitter ${identity}\n\n${body}`);
}

export function verifyCommit(repo: string, base: Base, commit: Commit) {
  for (const value of [commit.id, commit.tree, commit.parent]) oid(value, base.commit.length);
  if (!git(repo, ['cat-file', 'commit', commit.id]).equals(commitBytes(commit))) {
    throw new Error('Unexpected commit or parent.');
  }
}

export function commitSnapshot(repo: string, base: Base, agent: string, parent: string,
    files: TreeFile[], message: string, timestamp: string): Commit {
  const ref = agentRef(agent);
  if (fixtureTip(repo, base, agent) !== parent) throw new Error('Changed Git branch.');
  for (const file of files) checkPath(file.path);
  const tree = writeTree(repo, files, parent.length);
  const bytes = commitBytes({ tree, parent, message, timestamp });
  const commit = { id: object(repo, 'commit', bytes, parent.length), tree, parent, message, timestamp };
  verifyCommit(repo, base, commit);
  const actual = baseFiles(repo, commit.id);
  const expected = new Map(files.map(file => [file.path, file]));
  if (actual.length !== files.length || actual.some(f => {
    const file = expected.get(f.path);
    return !file || file.mode !== f.mode || !file.data.equals(f.data);
  })) throw new Error('Git snapshot mismatch.');
  git(repo, ['update-ref', '--no-deref', ref, commit.id, parent]); // compare-and-swap, never reset
  verifyBranch(repo, `relay/${agent}`, commit.id);
  return commit;
}

// Sole transport call. The destination is a fixed, private sibling created by
// the fixture host, not a remote name, path or URL supplied by the caller.
export function pushFixture(repo: string, base: Base, agent: string, commit: string, expected: string | null) {
  const destination = join(repo, '..', 'destination.git');
  if (fixtureTip(repo, base, agent) !== commit || fixtureTip(destination, base, agent) !== expected) {
    throw new Error('Publication ref changed.');
  }
  git(repo, ['push', '--no-verify', '--no-signed', '--no-follow-tags', '--recurse-submodules=no',
    '--porcelain', '--', '../destination.git', `${commit}:${agentRef(agent)}`]);
}
