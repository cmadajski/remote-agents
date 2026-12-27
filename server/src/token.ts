import { randomBytes } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, stateDir } from './config.ts';

process.umask(0o077);
const path = join(stateDir(), 'token.sha256');
const token = randomBytes(32).toString('base64url');
writeFileSync(path + '.new', digest(token), { flag: 'wx', mode: 0o600 });
renameSync(path + '.new', path);
// This command's stdout is the one-time pairing secret; never run it in service logs.
process.stdout.write(token + '\n');
