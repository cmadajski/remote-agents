# 0002 — Disposable containers, recoverable workspaces and reviewed GitHub pushes

**2026-12-27 · Phase 2 design, synthetic proofs only.** This records the operator's workflow and the proposed technical defaults. It does not grant access to a repository, a credential or GitHub. Keep the [Phase 1 scratch boundary](../security.md) until each replacement is tested.

## The workflow to build

The owner creates a GitHub repository and clones it onto the Fedora desktop **before** using Relay. Register that local repository once on the host. On the Pixel, choose a registered project, model, environment and enforced permissions. Let the agent edit and test an independent copy. Review the result, then decide whether to **Commit Only**, **Commit & Push** to a dedicated branch, or **Keep Working**.

The two priorities are **recovering work after a destructive mistake** and **publishing reviewed changes from the phone**. Do not build a repository browser, GitHub account sync, remote clone-on-demand, PR automation or automatic merging. Forgejo support can wait. Local import for isolation is not a request to clone from GitHub.

```text
Pixel → authenticated Relay API → supervisor → Pi RPC → host Ollama / approved provider
                                      │           └─ restricted tool calls
                                      │                     ↓
                                      │             rootless Podman container
                                      │                     ↕
                                      │             one agent's working files
                                      ├─ recovery store (outside the container)
                                      └─ trusted Git operations → approved GitHub branch
```

## 1. Separate execution from storage

- **Image:** reusable, versioned toolchain, not an image per agent. Start with one minimal prebuilt environment (e.g. Python with its test runner). Later add Node, Android, Rust or project-specific images. The host chooses approved images by immutable identity; no agent-selected images, automatic pulls or untrusted project builds on the host.
- **Container:** one disposable rootless Podman container per active agent run. A follow-up starts a fresh container with the same workspace and Pi session. Phone disconnects do not stop work. On settlement or cancellation, stop execution, capture the result and remove only the verified run's container. Reconcile orphaned containers after a crash; never replay commands automatically.
- **Durable state:** the service retains the workspace, branch, recovery points, Pi session, Relay history, review decisions and bounded test results outside the container. Keep writable temp/cache private to each run. **Neither the container layer nor the 90-minute smoke unit's `/run` directory is durable storage.**

**2D proof refinement:** keep at most one active container per run. In the [synthetic coding proof](../coding-tools.md), a terminal test request removes the editing container, revalidates the files and starts a separate read-only test container. This prevents project code from bypassing edit and recovery limits on the writable bind. The approved rootless Podman check passed on the developer account only, not the service.

Pi and inference stay on the host. Keep Pi's built-in host tools and automatic extensions disabled. An explicit tool adapter must route model-controlled reads, edits and test commands **inside** the matching container. No host-shell fallback, arbitrary command API, model-controlled Podman arguments or access to trusted Git operations. Ollama needs no GPU passthrough to the coding container.

| Profile | Workspace | Commands | Network |
| --- | --- | --- | --- |
| Read only | Read-only mount of authorized files | Read tools only, no shell or writes | None |
| Project write | Only that agent's files writable | Edits, builds and tests inside container | None |
| Dependency access (later) | Same confinement | Narrow, separately approved installation path | Restricted destinations only; off by default |

Use a non-root process, read-only root filesystem, dropped capabilities, no new privileges, SELinux enforcing, private temp space and host-enforced CPU, memory, PID, time and storage limits. No privileged mode, host networking, home mounts, host control sockets, credentials, SSH agent, host devices or sibling workspaces. Containers share the host kernel; a Git worktree and a prompt are not security boundaries. If a guarantee cannot be enforced, **do not advertise the profile**.

## 2. Import a committed base; never work in the desktop checkout

The host registry binds a project ID to a validated source, approved base ref, allowed profiles/images and an optional trusted GitHub destination. The phone selects IDs, not filesystem paths, repository URLs, arbitrary refs or credentials. Validate canonical paths, ownership, symlinks and Git identity on the host. Do not make the owner's home visible to the service to implement registration.

Prefer an owner-initiated export into a service-owned repository. Record the exact base commit and create a unique `relay/<agent-id>` branch and independent working files for each agent. Do not silently import dirty, untracked or ignored desktop files. Report what was excluded; if there is no committed base, ask for one. Never stash, clean, reset, relabel, switch branches or write into the desktop checkout.

This refines the original worktree proposal: start with independent copies. Host-managed worktrees are an optimization only if their shared metadata stays outside the sandbox. Never mount shared Git metadata, an external `.git` pointer, writable object store or hard-linked source files. Serialize writers per workspace. Keep Git's index, refs, configuration and credentials under trusted host control. Treat workspace paths, links, file types and contents as untrusted when inspecting results.

## 3. Recovery before destructive operations

**A checkpoint is not a commit. A commit is not a push. A push is not a complete backup.** The goal is to recover even if a command deletes the entire mounted working directory.

| When | Required behavior |
| --- | --- |
| Before first write | Record the base commit and a restorable baseline. Refuse writes if protection cannot be established. |
| During work | In the recommended policy, periodically capture changed files and checkpoint before potentially destructive tool batches. Quiesce writers or use consistent snapshots. Publish only complete, verified checkpoints. |
| Success, failure or stop | Preserve the workspace and results; capture final changes where possible. Stop is not rollback. Report incomplete capture explicitly. |
| Crash, restart or disk full | Keep the last good checkpoint and surviving files. Mark interrupted work accurately, pause unsafe writes and require explicit recovery. Never discard unsynced work to free space. |
| Restore or delete | Restore into a new location for comparison by default. Preserve the original. Require separate, explicit confirmation before deleting retained work, including dirty or unpushed data. |

Store recovery points outside all agent mounts. Track the workspace, base, timestamp, file manifest, integrity and coverage. Include eligible uncommitted edits, deletions and new files, not just tracked diffs. Decide and display exclusions for secrets, ignored files, generated output, large files and unsupported entries. Never follow links outside the workspace. Do not assume a file safe to **back up** is safe to **publish**. Show the last successful checkpoint and gaps; changes between snapshots can be lost. Local snapshots do not protect against disk loss. Define retention, quotas and independent encrypted backup/restore before real data.

Per-project policy choices:

- **Manual:** operator requests checkpoints, commits and pushes; baseline and preservation safeguards still apply.
- **Automatic local checkpoints (recommended default):** periodic and final recovery points; every commit and push still requires a decision.
- **Automatic branch backup (future, disabled):** only after separate opt-in, validated exclusions, secret checks and destination restrictions. Not part of initial Phase 2. Never target the default branch.

## 4. Review, commit and push from Android

**2E boundary:** the [mock review fixture](../review-demo.md) rehearses selection, review and stale-decision handling. Approve, Reject, Request changes and Keep working are receipts only, not any of the Git actions below. There is no destination. A future commit or push requires its own action-specific confirmation and revalidation; a mock receipt is never convertible to authority.

**2F boundary:** the [trusted host proof](../publication.md) exercises the four actions below independently, on fresh verified checkpoints with a fixed local bare destination. It shares the bounded diff renderer, not the 2E approvals. A real Git ref may advance in a disposable registry, not in the normal daemon, desktop checkout or GitHub. No automatic publication.

**2G boundary:** the [isolated publication demo](../publication-demo.md) connects Android to 2F through an authenticated, mock-only API. The host generates a fixed synthetic seed, edits it in trusted batches and verifies the final checkpoint for the exact successful run. No model, container or test runner. The client previews a single action, then confirms it separately. Reserve keys before dispatch, with lookup-only retries and fresh status after uncertainty. A rejected push needs separate confirmation to deliver the existing commit. This is not approval for real projects, external transport, service changes or a phone test.

**2H boundary:** the [scripted coding integration](../coding-publication.md) injects a different test-only project, with a v3 scoped workspace. A failed final checkpoint can be inspected only. Missing tests on a successful turn prohibit even pushing a previously reviewed local commit. Require a passing result, successful run, exact run ID, profile, content and new action-specific review. Simulated test results do not establish sandbox or service readiness.

Show project, base, agent branch, destination, changed files and counts, paginated diffs, test status and checkpoint state. Clearly flag deletions, binary files, truncation and exclusions. Offer an editable commit message; a suggestion is optional. Do not send private diffs to an external model for a suggestion without permission.

| Decision | Trusted host action |
| --- | --- |
| **Keep Working** | Retain changes and allow a follow-up. No commit, push or merge. |
| **Commit Only** | Commit exactly the reviewed changes to the Relay branch. Show the commit ID as local, not backed up remotely. |
| **Commit & Push** | Confirm the repository, destination branch, outgoing commits and message. Create the reviewed commit, then push only the approved branch. Show the confirmed remote result. |
| **Push existing commit** | After explicit confirmation, publish an already-created commit without creating a duplicate. |

Bind approval to an immutable review: project, workspace, base and branch tip, content/diff identity, intended action and destination. Invalidate stale approvals after edits, new runs or changed refs. Serialize review mutations and use durable idempotency keys. Approval of a diff alone never publishes it. Check **all** outgoing changes, including earlier unpushed commits, against exclusions and secret policy. Treat workflow files as potentially triggering external CI.

Only trusted host-side Git code can commit or publish. Use a controlled repository, explicit argument arrays, sanitized configuration and no untrusted hooks, filters, diff drivers, credential helpers or remote overrides. Keep narrowly scoped GitHub write authority in a separate trusted component, not in the phone, Pi, container or workspace. No personal SSH keys or forwarded `SSH_AUTH_SOCK`. Local commits require no GitHub login. A read-only key cannot push. Choose a repository-scoped write credential and host verification policy with the operator later.

Never push to `main`, the default branch or protected refs; never force-push, delete remote refs or auto-merge. A rejected, offline or ambiguous push must preserve the local commit and workspace. Reconcile the remote tip before retrying; show **local only**, **remote status unknown** or **pushed** truthfully. No blind retries. The owner decides how to integrate the branch on the desktop.

## Proof required before real use

Use synthetic repositories, sentinel files and a local bare Git remote. Test two agents from one base, unchanged desktop state, confinement and cancellation, recovery after deleting disposable files, interrupted snapshots, disk pressure, stale review, duplicate submissions, rejected pushes and lost acknowledgements. Prove restore and retry without data loss, duplicate commits or publication of unreviewed content. A live GitHub smoke test requires separate approval and a disposable target. See the [Phase 2 handoff](../../PHASE-2-HANDOFF.md) for build order.
