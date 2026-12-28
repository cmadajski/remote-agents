# Phase 2F — reviewed commits and local bare pushes

**Disposable synthetic repositories only.** This synchronous trusted-host library uses real Git objects, ref updates and a local `receive-pack`. Only the separate [2G publication fixture](publication-demo.md) connects Android to a fixed example using this library. There is no GitHub integration, Git credential, normal daemon route, Pi tool or general-purpose push command. `scratch` and the [2E review demo](review-demo.md) cannot reach this code. A 2E approval is **not** an authorization here.

## Reproduce

With the existing Node 24.18.x dependencies and `/usr/bin/git` (tested with 2.56.1), from the repository root:

```sh
(cd server && node --test test/publication.test.ts)
(cd server && npm run check && npm test)
python3 -B -m unittest discover -s deploy
# Optional regression checks: real Pi, scripted loopback providers, Podman double only
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:pi)
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:coding)
```

The [16 publication tests](../server/test/publication.test.ts) run without Podman, inference or network transport. They create and retire their own private temporary roots. The normal backend suite now includes these local file-transport tests. Do **not** substitute an existing project, bare repo, agent, service directory or remote. No real phone test is involved.

## Host flow

Use [ProjectRegistry](../server/src/projects.ts) as exercised by the tests. Only a trusted caller supplies host-approved project and agent IDs. Use a fresh [2B registration](project-workspaces.md), the independent `relay/<agent UUID>` branch and a [2C verified final checkpoint](recovery.md).

1. For a push fixture, `createFixtureDestination(projectId)` separately seeds a **new** private `projects/<id>/destination.git` from the same approved inbox bundle. Do this before retiring the synthetic bundle. Require the exact approved base, object format and default branch. Pin a generated destination UUID in both private directories. Never adopt an existing directory or accept a path, URL, remote name, Git option or refspec. Local commits require no destination.
2. `reviewPublication(projectId, agentId, {action, message})` returns a view, **not** a permission. Inspect the project, workspace, base, branch, local tip, checkpoint, test status, message, proposed changes and, for pushes, the destination UUID, branch, observed remote tip (null means absent) and **each** existing outgoing commit, message and diff. A new commit is shown separately as `changes`. Edits to the proposed message or action require another review.
3. **Only after an explicit decision**, `confirmPublication(projectId, agentId, key, {action, message, revision})` takes a fresh lowercase UUID key scoped to this workspace. The host obtains the same exclusive `writer/` marker used by coding and recovery, verifies the live tree against the latest successful final checkpoint and recomputes the review. Changed inputs or an intervening action invalidate the revision. No live files are staged. A confirmation is one synchronous operation, not an automatic retry loop.
4. `publicationStatus(projectId, agentId)` reads the controlled local and destination refs, without sending anything. It describes commit delivery, **not** whether the working files have changed or whether a disk backup exists. A matching retry of a confirmed request returns the immutable original receipt, even after a newer run. Different payload with the same key is a conflict. Do not treat a historical receipt as a current ref observation.

| Action | Effect after confirmation |
| --- | --- |
| `keep_working` | Empty message. Record `kept`, retain files and allow a separately requested follow-up. No Git mutation. |
| `commit_only` | Create exactly one reviewed commit with the supplied message. `local_only`; no transport. |
| `commit_and_push` | Create the reviewed commit, durably record its ID, then attempt the approved push **once**. |
| `push_existing` | Empty message. Require a clean checkpoint relative to the current tip. Review all outgoing commits again. Attempt that exact tip, with no new commit. |

## What is bound and checked

- The [publication revision](../server/src/publication.ts) is a separate SHA-256 digest over the workspace binding, approved base, ledger generation and complete view, including action, message, refs, destination, outgoing history and checkpoint ID. The checkpoint digest covers the full bytes, paths, modes, coverage, sequence and outcome, not just visible hunks. Even a new turn with identical files invalidates the previous review. A digest detects drift; it is not caller authentication.
- Version 3 `project-write` workspaces require a passed terminal `project_test` recorded in that exact final point. `read-only` cannot publish. The v2 **trusted batch test fixture only** can exercise Git without a runner; it reports `not_run`, never passed. The 2D integration here uses a double, not an actual container test. No publication from interrupted, failed, cancelled, altered, unsafe, incompletely protected or unverified work.
- Share only the bounded [2E diff renderer](../server/src/review.ts). Reject excluded paths, binary or unsafe changes, incomplete or truncated previews and changes to Git policy or selected CI paths, including `.github/`. Scan both full sides of every changed file and the commit messages for fixture secret markers. Reapply the policy to every outgoing commit including changes later reverted. No partial staging. These heuristics **are not a production secret scanner or CI policy**. The seeded base and its history are independently trusted synthetic inputs.
- [Git plumbing](../server/src/git-base.ts) writes raw blobs without filters, builds trees from NUL-framed entries and creates a single-parent commit with fixed fixture identity, checkpoint time and LF-terminated message. Read back its header and raw tree, verify every byte and executable bit, then compare-and-swap the dedicated ref. No checkout, index, model-controlled command, user Git configuration, hook, signing or credential helper. The registered base remains fixed; later writers verify the ledger's new expected tip rather than resetting to the base.
- Fresh bare repositories have pinned local configuration, hooks disabled on both ends, and receiver-side deletion and non-fast-forward denial. Both default branches must still be the approved non-Relay base. Git protocols are disabled except `file` for the one push to the fixed sibling. Send an explicit full object ID to **only** `refs/heads/relay/<same UUID>`; no force, tags, deletes, merges or submodules. Reject symbolic aliases, pre-existing unowned branches, unexpected rewinds, changed destination identity or other divergence. There is no protected-branch discovery: all other refs are out of scope by construction.

## Failure, inspection and rollback

- `agents/<UUID>/publication.json` is a versioned, checksummed, private per-workspace ledger outside the mount. Store the local commit and `remote_unknown` receipt **before transport**, then update after independently reading the remote ref. Stage with exclusive creation, flush, verify, rename and sync. Keys, commit messages, object IDs, snapshots and reviews are sensitive unencrypted host state. Limits: 64 decisions, 512 KiB ledger, 32 outgoing commits, existing checkpoint and diff ceilings. No automatic pruning.
- **Rejected:** an unchanged verified destination means `local_only`. Preserve the commit, branch, checkpoint and working files. Reinspect the destination and use a **new** review and key for `push_existing` if still appropriate. Do not repeat Commit & Push. Both object formats were tested against a real receive-pack ref-lock rejection: retry sent the original commit ID with the same parent, not a duplicate.
- **Lost response:** even after an apparent transport error, an observed matching tip means `pushed`. If the read fails or is unexpected, report `remote_unknown`. Inspect again once available. If the tip is already present, there is nothing to send. A third, unrecognized tip requires manual investigation, not a reset or force push.
- **Interrupted or uncertain receiver shutdown:** retain `writer/`, any `publication.pending`, refs, objects and snapshots. Stop new work and establish that all prior Git processes and workers have stopped before inspecting the complete private state. Never promote pending bytes, remove a stale lock, reconstruct a missing receipt from assumptions or resume automatically. A process exit between ref update and first receipt is deliberately blocked for offline inspection. Restore verified points to fresh comparison directories only. The proof covers process loss, not sudden power or disk loss.
- No deployment or state migration. Older disposable registrations without the pinned bare configuration fail Git preflight; do not rewrite them in place. Verified comparison restore is independent of Git. Retire only disposable roots created for this proof. There is no service, phone, networking or credential rollback.

## Remaining gates

Assumes trusted, private, quiescent host metadata and a single cooperating writer per agent branch, including its destination. This is not a defense against a hostile same-UID process, concurrent external ref writers, filesystem races or a real hosting service. Use only [authenticated action-specific confirmations](api.md#local-git-publication-fixture) and fresh delivery status against verified fixture inputs, not mock receipts. Before any external publication, separately agree a scoped publishing identity, destination and branch protection, secret/CI policy, transport identity checks, persistent storage, restore and outage reconciliation. Keep service and runner egress closed. A GitHub trial requires separate operator approval and a disposable target. See [ADR 0002](adr/0002-sandbox-recovery-and-git.md).
