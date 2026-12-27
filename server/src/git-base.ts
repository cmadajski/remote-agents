// Trusted host-side Git for synthetic fixtures. cwd is always our private bare
// repository, never the exporter, a workspace, or a directory from a request.
import { spawnSync } from 'node:child_process';

export type Base = { branch: string; commit: string };
export const limits = { bundle: 8 << 20, files: 512, file: 1 << 20, total: 8 << 20, depth: 16 };

function git(cwd: string, args: string[], input?: Buffer, workTree?: string) {
  const result = spawnSync('/usr/bin/git', ['--git-dir=.', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0', ...(workTree ? [`--work-tree=${workTree}`] : []), ...args], {
    cwd, input, timeout: 10_000, maxBuffer: limits.total + (128 << 10),
    env: { PATH: '/usr/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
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

export function importBundle(repo: string, base: Base, bundle: Buffer) {
  const format = objectFormat(base);
  git(repo, ['init', '--quiet', '--bare', '--template=', `--initial-branch=${base.branch}`, `--object-format=${format}`, '.']);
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
