# Phase 2C — local recovery proof

**2026-12-27 · Synthetic workspaces only.** The [host registry](../server/src/projects.ts) protects the disposable copies from [2B](project-workspaces.md). No daemon, Android, Pi, container, Git publishing, credential or service changes. `scratch` is still the only live profile. These are local snapshots, not commits, remote backups or resumable commands.

## Reproduce

From the repository root, with the existing dependencies, Node 24.18.x and `/usr/bin/git`:

```bash
(cd server && node --test test/projects.test.ts test/recovery.test.ts)
(cd server && npm run check && npm test)
python3 -B -m unittest discover -s deploy
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:pi)  # optional, scripted loopback only
```

Passed on Node 24.18.0 and Git 2.56.1: 21 targeted tests (8 workspace, 13 recovery), TypeScript checking, all 38 backend tests, 3 deployment gate tests and the separate Pi 1.9.0 scripted integration.

The [recovery tests](../server/test/recovery.test.ts) create private temporary roots and use real local Git bundles. They delete **only synthetic working files**. No Podman, live checkout, network transport, model, phone or account setup. Don't point this library at an existing project, state directory or smoke unit.

- On SHA-1 and SHA-256, compare the committed baseline with the materialized files. Edit a tracked file, add an executable binary under a UTF-8 name, remove a tracked file, then perform another destructive batch. Remove the entire disposable `files/` tree. Reopen and restore both intermediate and final states, including the eligible new files, deletions and executable changes. Check repeated restores, the original desktop, branch tips and recovery history are independent and unchanged.
- Exercise failed work and cooperative stop. Exit a child process during snapshot publication, reopen, and verify no pending data is promoted, no writer is restarted and surviving uncaptured bytes remain intact. Simulate low available space and a partial write returning `ENOSPC`; **do not fill a real disk**. Reject unsafe entries, damaged or foreign checkpoints and traversal, including a forged manifest with a recomputed checksum. Exercise retention at capacity, missing history, out-of-band edits and Git ref loss.

## What is protected

The [recovery library](../server/src/recovery.ts) uses the private host registry root, not a container layer, Pi session, desktop checkout or `/run/relay-pi-smoke`. Only `files/` is a candidate for a future mount.

```text
agents/<UUID>/record.json                    v2 binding, published after baseline
              files/                         working copy, potentially missing
              checkpoints/<NNNN>-<sha256>    complete immutable full copy
                          head               latest checkpoint ID
                          pending            staged bytes, never a restore source
                          head.pending       unfinished pointer update
              writer/                        exclusive lease; retained on interruption
              restore-<random>/files/         verified comparison copy, not a new workspace
```

1. `createWorkspace(projectId, agentId)` verifies the raw Git bytes, file set and executable bits against the copy and publishes a verified **baseline** before enabling a writer. A failed baseline leaves no usable workspace record. Preserve suspect files and any reserved branch. Phase 2B v1 agent records are not silently upgraded or re-baselined from a possibly dirty tree. No change to the scratch database.
2. `runBatches(projectId, agentId, batches, signal?)` holds the same exclusive lease across all callbacks. Recheck history and current coverage before writing. Each trusted test callback must return only after **all** writers are stopped. The fixture period is one completed batch: **periodic** points between batches, a **final** point on success, thrown failure or cooperative cancellation. This protects the next potentially destructive batch without copying files during a write. `withWriter` is the single-batch form. No background timer, preemption or rollback. An abort signal cannot itself stop a subprocess. An in-flight batch can lose work since the previous point.
3. Each point has a versioned JSON header and the raw included bytes in manifest order. It records project, workspace, base commit, branch, sequence, UTC time, kind, final outcome, paths, sizes, private modes, SHA-256 digests, tracked deletions and named exclusions. The ID hashes the entire envelope. Stage exclusively, flush, reopen and check the identity, paths, lengths and hashes, then rename and sync the directory. Update `head` separately by flushed temporary file and rename. A lost acknowledgement or stale pointer does not destroy an independently verified copy. This assumes trusted private host metadata; checksums detect corruption, not an attacker able to replace the store.

### Fixture coverage and limits — not production policy

- Full copies of eligible regular files, including empty, binary and new files. Track the Git owner-executable distinction as 0700 vs 0600. Deletions are reflected by absence, never by applying a patch onto existing files. No empty directories, timestamps, ownership, ACLs or xattrs. The manifest and excluded names are sensitive too.
- Reject a secret-named committed file at baseline. Exclude new files under `.env`/`.env.*`, `.npmrc`, `.netrc`, `.ssh`, `.aws`, `credentials`/`credentials.*`, `id_rsa`, `id_ed25519` or names ending `.pem`, `.key`, `.p12`, `.pfx`. This small case-insensitive name list **does not detect secret content**. The private Git bundle may already contain sensitive history.
- For new files also exclude `node_modules`, `build`, `dist`, `.cache`, `.venv`, `__pycache__`, `.gradle` path components and `*.pyc`, and current Git ignore matches (`git check-ignore --no-index` after validating the whole idle tree). An agent can change `.gitignore` and therefore coverage. Report exclusions, don't remove the original files. Tracked edits remain eligible even if newly ignored. Recovery eligibility is not publication approval.
- Enforce the [2B limits](project-workspaces.md) **before filtering**. Links, special files, unsafe paths, invalid UTF-8, foreign ownership, set-ID modes or oversize entries fail the capture rather than pretending coverage. The host must control the tree exclusively. No guarantee against a concurrently mutating tree or hostile mounts.
- Retain every point. At most 32 per workspace including baseline, 8 MiB payload and 3 MiB header per point. Preflight available space for one maximum point plus 16 MiB headroom before a batch, capture publication or restore. Refuse more work on exhaustion; never evict an older point to proceed. This is not reserved space or an aggregate quota. Copies, temporary data, restores, Git objects and other workspaces also cost space.

[Phase 2D](coding-tools.md) reuses this exclusive lease and checkpoint format with a v3 workspace binding, verified snapshots after dynamic writes and a final record of whether Pi history is required. An interrupted Pi outcome blocks reuse even after clean container removal. If cleanup is uncertain, do not capture an active tree: preserve `writer/container.json` and follow the 2D inspection procedure first.

[Phase 2F publication](publication.md) shares the same writer marker but never appends checkpoints. It verifies the current tree against an immutable successful final point, and stores a separate per-workspace ledger outside `files/`. A new scoped final checkpoint also records the bounded terminal test outcome. Missing historical test status is not a pass. The baseline remains the registered base even when the private branch advances. Restore reads neither publication records nor Git refs. An interrupted ref update or uncertain transport can leave `writer/`; keep the entire registry and destination for offline inspection.

## Offline reconciliation and non-destructive restore

Use the library as in the test, with host-approved IDs only. **First establish that all previous writers are stopped**; a marker alone cannot distinguish live from dead. Never clear it because of age.

1. `registry.reconcile(projectId, agentId)` verifies stored points independently and reports `points`, `lastGood`, `pending`, `damaged` and `state`. A retained lease means `interrupted` on cold start, or `incomplete` if a handled failure could leave the extra marker. If a full disk prevents that marker, the original lease still blocks writes. A missing, changed or unsafe working tree, invalid history or unfinished publication is not ready. `full` means the point limit was reached. Missing or mismatched Git refs block writing (`git-unavailable`) without invalidating a separately verified comparison copy. Do not retry a command or infer its effects from the last checkpoint.
2. Compare the last verified timestamp, coverage and exclusions with surviving files. Preserve the **entire** private state, including partial files. On pressure, stop writes and arrange capacity separately; never clean unsynced work to make room. Do not treat `pending` as a successful point, overwrite a damaged snapshot, reset Git or assume an unacknowledged operation did not happen.
3. `registry.restore(projectId, agentId, point.id)` checks the workspace binding and chosen point without reading or recreating the original `files/`. It writes only to an exclusive new sibling directory, rechecks the copy before renaming `pending/` to `files/`, and returns `{path, point}`. It never accepts a destination path. Compare privately; a failed restore can leave an unpublished `pending/`. Restoration neither releases a lease nor grants permission to continue writing. There is no in-place repair, unlock, prune or delete operation.

**Rollback and remaining gates:** the tests remove their own temporary roots. Nothing to uninstall, restart, migrate or revert for `scratch`. Keep any ambiguous non-test state intact for explicit operator review. This proof exercises process loss and simulated write failure, **not** power loss, a durable service volume or disk loss. Restoration requires the private project and workspace records, not the live Git refs or working files. Before valuable data, agree exclusions, retention, quotas and a separate encrypted backup/restore drill. Validate the persistent runner identity, quiescence and storage boundaries before integration. See [ADR 0002](adr/0002-sandbox-recovery-and-git.md) and the [handoff](../PHASE-2-HANDOFF.md).
