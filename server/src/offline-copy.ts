// Test only. All three roots are distinct private temporary() directories.
// No live paths, archive extraction, service hooks or recovery-in-place.
import { createHash } from 'node:crypto';
import fs, { lstatSync, mkdirSync, opendirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { uuid } from './domain.ts';
import { greetingCommit } from './git-base.ts';
import { byPath, directory, readPrivate, syncDirectory } from './project-files.ts';

const state = 'publication-fixture';
const manifest = 'manifest.json';
const maxEntries = 1024;
const maxFile = 4 << 20;
const maxTotal = 16 << 20;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Offline = { quiescent: boolean };
type Trusted = Offline & { digest: string };
type Entry = { path: string; mode: number; data?: Buffer };

function names(path: string, limit: number) {
  const dir = opendirSync(path);
  const result: string[] = [];
  try {
    for (let item; (item = dir.readSync());) {
      if (result.length >= limit) throw new Error('Too many fixture entries.');
      result.push(item.name);
    }
  } finally { dir.closeSync(); }
  return result.sort();
}

// Fixed direct children only: no configurable relative paths or nested roots.
function root(path: string, options: Offline) {
  if (options?.quiescent !== true) throw new Error('Stop all writers before copying.');
  if (dirname(path) !== tmpdir() || !/^relay-test-[a-zA-Z0-9]{6}$/.test(basename(path))) {
    throw new Error('Expected a disposable test root.');
  }
  const info = lstatSync(directory(path));
  if ((info.mode & 0o7777) !== 0o700) throw new Error('Unsafe test root mode.');
  return info.dev;
}

// Scope the drill to a clean 2G fixture with confirmed decisions. The caller
// checks application status before shutdown; this is not a database/Git fsck.
function checkFixture(entries: Entry[]) {
  const files = new Map(entries.map(e => [e.path, e.data]));
  function required(path: string) {
    const data = files.get(path);
    if (!data?.length) throw new Error('Incomplete fixture.');
    return data;
  }
  const project = 'registry/projects/publication-demo';
  const marker = JSON.parse(required('fixture.json').toString());
  if (marker.version !== 1 || marker.commit !== greetingCommit ||
      !uuid.test(marker.destination) || marker.destination !== required(`${project}/destination-id`).toString() ||
      marker.destination !== required(`${project}/destination.git/fixture-id`).toString() ||
      !required('relay.sqlite').subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) {
    throw new Error('Unexpected publication fixture.');
  }
  required('registry/incoming/publication-demo.bundle');
  required('registry/seed.git/HEAD');
  required(`${project}/record.json`);
  required(`${project}/repo.git/HEAD`);
  required(`${project}/destination.git/HEAD`);
  const agents = entries.filter(e => /^registry\/agents\/[^/]+$/.test(e.path));
  if (!agents.length) throw new Error('Missing fixture agent.');
  for (const { path } of agents) {
    const prefix = `${path}/checkpoints/`;
    const head = required(prefix + 'head').toString();
    const points = entries.filter(e => e.path.startsWith(prefix) && e.path !== prefix + 'head');
    if (!uuid.test(basename(path)) || points.length < 2 || points.length > 32 || points.at(-1)?.path !== prefix + head ||
        points.some(({ path, data }, i) => !data || path !== `${prefix}${String(i + 1).padStart(4, '0')}-${sha256(data)}`)) {
      throw new Error('Invalid fixture checkpoint history.');
    }
    for (const name of ['record.json', 'publication.json', 'files/greeting.txt', 'files/visits.txt']) required(`${path}/${name}`);
  }
}

function inspect(path: string, options: Offline, backup: boolean) {
  const device = root(path, options);
  const expected = backup ? [manifest, state] : [state];
  if (names(path, 2).join('/') !== expected.join('/')) throw new Error('Unexpected fixture contents.');
  const entries: Entry[] = [];
  let remaining = maxTotal;
  function visit(relative: string, depth: number) {
    const full = join(path, state, relative);
    const info = lstatSync(full);
    const mode = info.mode & 0o7777;
    if (depth > 12 || relative.length > 512 || entries.length >= maxEntries ||
        info.dev !== device || info.uid !== process.getuid!()) throw new Error('Unsafe or oversized tree.');
    if (info.isDirectory() && mode === 0o700) {
      entries.push({ path: relative, mode });
      const children = names(full, maxEntries - entries.length);
      if (!depth && children.join('/') !== 'fixture.json/registry/relay.sqlite') throw new Error('Expected clean stopped state.');
      for (const name of children) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || /^(writer|pending|pending\.json|incomplete)$|\.(pending|lock)$/.test(name)) {
          throw new Error('Unsafe or unfinished fixture entry.');
        }
        visit(join(relative, name), depth + 1);
      }
    } else {
      if (!info.isFile() || info.nlink !== 1 || (mode !== 0o400 && mode !== 0o600)) throw new Error('Unsafe fixture file.');
      const data = readPrivate(full, Math.min(maxFile, remaining));
      remaining -= data.length;
      entries.push({ path: relative, mode, data });
    }
  }
  visit('', 0);
  checkFixture(entries);
  // Never use a manifest as a path list. Rebuild the sole valid encoding
  // from the whole on-disk tree, including empty directories and exact modes.
  const bytes = Buffer.from(JSON.stringify({ version: 1, entries: entries.sort(byPath).map(({ path, mode, data }) =>
    data ? { path, mode, size: data.length, sha256: sha256(data) } : { path, mode }) }));
  if (backup) {
    const file = join(path, manifest);
    const info = lstatSync(file);
    if (!info.isFile() || info.dev !== device || (info.mode & 0o7777) !== 0o600 ||
        !readPrivate(file, bytes.length).equals(bytes)) throw new Error('Invalid backup manifest.');
  }
  return { entries, bytes, digest: sha256(bytes) };
}

// Record separately while the known-good synthetic source is still available.
export function stoppedDigest(source: string, options: Offline) {
  return inspect(source, options, false).digest;
}

function verified(path: string, options: Trusted, backup: boolean) {
  const tree = inspect(path, options, backup);
  if (tree.digest !== options.digest) throw new Error('Untrusted fixture digest.');
  return tree;
}

export function verifyBackup(backup: string, options: Trusted) {
  verified(backup, options, true);
}

function copy(from: string, to: string, options: Trusted, restoring: boolean) {
  root(to, options);
  if (from === to || names(to, 2).length) throw new Error('Expected a fresh empty destination.');
  const { entries, bytes } = verified(from, options, restoring);
  const target = join(to, state);
  const create = { flag: 'wx', flush: true };
  for (const { path, mode, data } of entries) {
    const file = join(target, path);
    if (data) fs.writeFileSync(file, data, { ...create, mode });
    else mkdirSync(file, { mode }); // includes the new state root; never overlay
  }
  for (const entry of entries.reverse()) if (!entry.data) syncDirectory(join(target, entry.path));
  if (!restoring) fs.writeFileSync(join(to, manifest), bytes, { ...create, mode: 0o600 });
  syncDirectory(to);
  verified(to, options, !restoring); // re-open the actual output before accepting it
  return target;
}

export function backupFixture(source: string, backup: string, options: Trusted) {
  copy(source, backup, options, false);
}

export function restoreFixture(backup: string, destination: string, options: Trusted) {
  return copy(backup, destination, options, true);
}
