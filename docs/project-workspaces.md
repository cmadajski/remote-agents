# Phase 2B — local registration and independent working files

**2026-12-27 · Synthetic repositories only.** The [host library](../server/src/projects.ts) is tested independently of the daemon. There is no registration endpoint, user-facing import command, writable Pi tool or new Android profile. Relay still offers only `scratch`. Do not point this prototype at a real checkout, bundle or live state directory.

## Run the proof

From the repository root, with the existing server dependencies, Node 24.18.x and `/usr/bin/git` (tested on Fedora with Git 2.56.1):

```bash
(cd server && node --test test/projects.test.ts)
(cd server && npm run check && npm test)
python3 -B -m unittest discover -s deploy
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:pi)  # optional scripted loopback only
```

Type checking, all 25 backend tests, 3 deployment gate tests and the scripted Pi integration passed. The eight [project tests](../server/test/projects.test.ts) make fresh temporary desktop and service directories. They use real Git, not a mocked importer. No Podman run, credentials, network transport or phone is needed for those tests.

- SHA-1 and SHA-256: export a committed branch with staged and unstaged changes, a staged addition, untracked and ignored files on the desktop. Compare file bytes, modes, inodes, link counts and modification times including `.git` before export and after the test. The export is removed before creating the agents.
- Two agents get separate refs and independent regular files. Raw binary, empty, executable and UTF-8 files survive. A required source-side smudge filter and `export-ignore` do not change the result. Edit A, delete a file in B and reopen A through a new registry instance. Reject a second writer on A while B can proceed.
- Reject unapproved IDs, refs and commits, multi-ref, malformed and incremental bundles, linked or public inbox files, unsafe paths, committed links, submodules and oversized files. Do not reuse a pre-existing branch, symbolic alias, mismatched workspace, missing files directory or changed Git identity. Preserve edits after a writer error. A child process exiting while holding a writer slot leaves only that workspace blocked.

## Owner export and service boundary

Use an **owner-initiated, single-branch Git bundle** rather than giving the service a desktop path or relaxing `ProtectHome`. In the test the owner side runs `git bundle create - refs/heads/main` inside a disposable repository and captures the output in a private file. The service receives an independently approved project ID, branch name and full commit ID, not a URL, checkout path or arbitrary revision expression. The fixture simulates both identities under one UID. A future trusted transfer helper must copy bytes to a new service-owned file, then publish it in a private inbox **after** completing the copy. Do not grant the desktop or a container write access to service state. No transfer helper or account is installed here.

A complete bundle includes the branch's **reachable committed history**, potentially sensitive even when a file was deleted at the tip. It does not carry the desktop's index or working tree. Registration reports exclusion categories, not individual private paths: the service never scans the desktop, cannot tell whether it was dirty and does not certify that the commits are secret-free. Previously tracked files remain tracked even if an ignore rule now matches them. Require provenance review and a separate data policy before real imports.

```text
<private registry root>/                   separate from the Phase 1 database
  incoming/<id>.bundle                     private, single-link, completed export
  projects/<id>/record.json                version, ID, approved branch, commit, object format
  projects/<id>/repo.git/                   trusted bare repo, no remote or alternates
  agents/<agent UUID>/record.json          version, project, agent, base commit, relay/<UUID>
  agents/<agent UUID>/writer/              exclusive marker, retained on interruption or capture failure
  agents/<agent UUID>/checkpoints/         2C local recovery history outside the mount
  agents/<agent UUID>/files/               only potential future mount; no .git file or directory
```

1. `ProjectRegistry.register({id, branch, commit})` reads only `incoming/<id>.bundle`. [Git operations](../server/src/git-base.ts) run in a new private bare repository with a minimal environment, no inherited Git configuration, transport, replacement objects, templates or hooks. Unbundle from stdin, require exactly the approved head and a commit object, create the base ref, run strict `fsck` and validate the tip tree. The versioned record is published last. Duplicate registration never replaces an existing project. `project(id)` rechecks the stored identity and base ref.
2. `createWorkspace(id, agentId)` reserves a new directory by lowercase UUID, copies raw `ls-tree -rzl` / `cat-file --batch` blobs into new files, then creates `refs/heads/relay/<UUID>` only if absent. No checkout, archive substitutions, LFS downloads, submodule initialization, hard links or shared Git metadata in the copy. The branch stays at the base unless an explicit [2F fixture publication](publication.md) advances it; editing files is **not** committing. No existing workspace is reset or silently recreated. As of [2C](recovery.md), a verified committed baseline is mandatory before publishing the v2 workspace record.
3. `withWriter(id, agentId, callback)` uses exclusive directory creation, verifies the workspace binding, checks the direct branch tip and validates the quiescent files before and after successful work. Only a trusted fixture callback receives the files path. It must await all writes before returning. This coordinates cooperating host processes; it does not confine code. A worker error retains files and releases the marker **only after** successful final capture. An abrupt process loss or protection failure leaves the marker; never steal it based on elapsed time.

[Phase 2F](publication.md) pins the bare configuration at import and optionally seeds a separate private `projects/<id>/destination.git` from the same approved bundle before the fixture retires it. The writer verifies the stored local tip (initially the base) against the direct branch. Old disposable imports without this configuration fail Git checks; preserve them for offline comparison, never rewrite them in place.

## Limits, rollback and next step

- Strict UTF-8 paths, at most 16 components and 1,024 bytes; regular files only. Reject `.git` segments, traversal, control characters, backslashes, links and special files. Copy only the Git executable distinction, using private permissions. Fixture ceilings: 8 MiB bundle, 512 files, 1 MiB each, 8 MiB total working bytes, 10 s per Git call. These are **not** a quota on Git history expansion, disk use or memory. The synchronous importer assumes trusted, small, quiescent synthetic exports and private host metadata. Do not put it on an API request path.
- Tests remove only their temporary roots. The library removes failed unpublished imports and incomplete materializations it just created. Ambiguous ref creation, missing records, interrupted writers or suspect files require inspection; preserve them. No service restart, migration, image change or cleanup of user state is needed to return to Phase 1.
- [Phase 2C](recovery.md) adds a synthetic recovery proof only. Before valuable work: validate a separate runner/service identity, bounded import and storage, race-safe filesystem access, secret exclusions, independent backup and crash reconciliation. Future integration must persist the authorized profile and workspace with a versioned migration before exposing them to the supervisor. See [ADR 0002](adr/0002-sandbox-recovery-and-git.md) and the [handoff](../PHASE-2-HANDOFF.md).
