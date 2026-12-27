// Private host metadata and quiescent synthetic trees only. Not a traversal
// primitive for a concurrent writer, hostile mount namespace or live container.
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, realpathSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { checkPath, limits } from './git-base.ts';

export type TreeFile = { path: string; mode: number; data: Buffer };

export function directory(path: string) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) || realpathSync(path) !== path) {
    throw new Error('Expected an owned, private, canonical directory.');
  }
  return path;
}

export function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function readOwned(path: string, max: number, privateOnly: boolean) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid!() || s.nlink !== 1 || (s.mode & 0o6000) ||
        (privateOnly && (s.mode & 0o077)) || s.size > max) throw new Error('Unsafe or oversized file.');
    const bytes = Buffer.alloc(s.size);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    if (n !== s.size) throw new Error('Incomplete file.');
    return bytes;
  } finally { closeSync(fd); }
}

export function readPrivate(path: string, max = 4096) { return readOwned(path, max, true); }

// Validate even excluded entries before opening any workspace file or consulting Git.
export function inspectTree(root: string) {
  directory(root);
  let remaining = limits.files * limits.depth;
  let total = 0;
  const entries: { path: string; mode: number }[] = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  function visit(relative: string) {
    const names = readdirSync(join(root, relative), { encoding: 'buffer' });
    remaining -= names.length;
    if (remaining < 0) throw new Error('Too many workspace entries.');
    for (const name of names) {
      const path = relative + utf8.decode(name);
      checkPath(path);
      const stat = lstatSync(join(root, path));
      if (stat.uid !== process.getuid!() || (stat.mode & 0o6000)) throw new Error('Unsafe workspace owner or mode.');
      if (stat.isDirectory()) {
        visit(path + '/');
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe workspace entry.');
      total += stat.size;
      entries.push({ path, mode: stat.mode & 0o100 ? 0o700 : 0o600 });
      if (entries.length > limits.files || stat.size > limits.file || total > limits.total) throw new Error('Oversized workspace.');
    }
  }
  visit('');
  return entries.sort(byPath);
}

export function byPath(a: { path: string }, b: { path: string }) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function readTreeFile(root: string, path: string) {
  return readOwned(join(root, path), limits.file, false);
}

// The caller must exclusively create a fresh root. No overlay onto existing work.
export function writeTree(root: string, files: TreeFile[]) {
  for (const { path, mode, data } of files) {
    checkPath(path);
    const dest = join(root, path);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, data, { flag: 'wx', mode });
  }
}
