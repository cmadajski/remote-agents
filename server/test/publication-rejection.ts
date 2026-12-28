// Disposable API and JVM tests only. Derive the branch from the server's
// first preview; the pipe supplies no filesystem path or Git arguments.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { uuid } from '../src/domain.ts';
import type { confirmPublication, reviewPublication } from '../src/publication.ts';
import { git } from './project-fixture.ts';

export function rejectFirstPush(root: string, preview: ReturnType<typeof reviewPublication>) {
  const { agentId, base } = preview;
  assert.ok(uuid.test(agentId));
  assert.equal(preview.projectId, 'publication-demo');
  assert.equal(preview.action, 'commit_and_push');
  assert.equal(preview.branch, `relay/${agentId}`);
  assert.equal(preview.destination?.branch, preview.branch);
  assert.equal(preview.destination?.expectedTip, null);
  assert.equal(preview.tip, base);
  const project = join(root, 'registry/projects/publication-demo');
  const repo = join(project, 'repo.git');
  const destination = join(project, 'destination.git');
  const ref = `refs/heads/relay/${agentId}`;
  const tip = (path: string, name: string) => git(path, 'rev-parse', '--verify', name).toString().trim();
  assert.equal(tip(repo, ref), base);
  assert.equal(tip(destination, 'HEAD'), base);

  // Force receive-pack itself to reject just this ref. Never unlock an existing file.
  mkdirSync(join(destination, 'refs/heads/relay'), { mode: 0o700 });
  const lock = join(destination, ref + '.lock');
  writeFileSync(lock, agentId, { flag: 'wx', mode: 0o600 });
  let retained: string | undefined;
  let delivered = false;
  return {
    confirmPath: `/api/v1/agents/${agentId}/publication/confirm`,
    inspect(receipt: ReturnType<typeof confirmPublication>) {
      assert.equal(receipt.agentId, agentId);
      assert.equal(receipt.branch, preview.branch);
      assert.equal(receipt.checkpoint, preview.checkpoint);
      assert.deepEqual(receipt.destination, preview.destination);
      assert.equal(receipt.localTip, tip(repo, ref));
      if (!retained) {
        assert.equal(receipt.action, 'commit_and_push');
        assert.equal(receipt.status, 'local_only');
        assert.equal(receipt.revision, preview.revision);
        retained = receipt.localTip;
        assert.notEqual(retained, base);
        // The receiver got the object, but could not publish the branch.
        assert.equal(git(destination, 'cat-file', '-t', retained).toString().trim(), 'commit');
        assert.equal(git(destination, 'for-each-ref', ref).length, 0);
        assert.equal(readFileSync(lock, 'utf8'), agentId);
        unlinkSync(lock);
      } else {
        assert.equal(delivered, false);
        assert.equal(receipt.action, 'push_existing');
        assert.equal(receipt.status, 'pushed');
        assert.equal(receipt.localTip, retained);
        delivered = true;
      }
    },
    verify() {
      assert.ok(delivered && retained);
      for (const path of [repo, destination]) {
        assert.equal(tip(path, ref), retained);
        assert.equal(tip(path, `${ref}^`), base);
        assert.equal(tip(path, 'refs/heads/main'), base);
      }
    },
  };
}
