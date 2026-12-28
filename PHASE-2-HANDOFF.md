# Relay — Phase 2 handoff

**Updated 2026-12-27 · Start here in a fresh session.** Phase 1 works on a disposable fixture. The [Phase 2A rootless Podman probe](docs/sandbox-probe.md) passed all six real checks under the Fedora developer account, **not** the service. [Phase 2B registration and independent Git workspaces](docs/project-workspaces.md) passed on synthetic SHA-1 and SHA-256 repositories. [Phase 2C recovery](docs/recovery.md) restored edited and new files after deletion of disposable trees. [Phase 2D scoped coding tools](docs/coding-tools.md) passed with real Pi, a scripted model and real rootless Podman under the developer account. [Phase 2E Android review](docs/review-demo.md) builds and passes offline checks against synthetic fixtures; not device tested. [Phase 2F trusted Git proof](docs/publication.md) passed with disposable local bare destinations only. [Phase 2G](docs/publication-demo.md) connects Android review to verified synthetic edits and local Git with a separate mock. **This is not a deployed workflow or a connection to Pi edits.** Agree the next integration boundary with the owner. No real projects, external publication or new live execution profiles.

## Suggested first prompt

> Read `PHASE-2-HANDOFF.md`, `docs/publication-demo.md`, `docs/publication.md`, `docs/review-demo.md`, `docs/coding-tools.md`, `docs/recovery.md`, `docs/project-workspaces.md`, `docs/sandbox-probe.md` and the referenced design and safety docs. Propose the next small, independently testable integration step. Keep synthetic repos and disposable local bare destinations separate from the normal daemon. Never publish this checkout. Require fresh, action-specific review of a verified snapshot; do not treat demo receipts as permissions. Preserve scratch, auth, idempotency, replay and recovery. No real project access, external remotes, GitHub, new live profiles, credentials, inference, Podman runs, service changes or phone installation.

## Context and decisions

- Work in `~/Code/remote-agents` on Fedora, branch `main`. Phase 1 code through `a395ef7`; `c2b035a` recorded successful Pixel testing. Check `git status -sb` and `git log -5 --oneline` rather than assuming a clean checkout. Work is local; **no push authorized**. This repository uses Git SHA-256; don't hard-code 40-character object IDs.
- Read [ADR 0002: sandbox, recovery and Git](docs/adr/0002-sandbox-recovery-and-git.md) for the latest operator decisions. It refines the original worktree and roadmap guidance. The owner manually creates and clones GitHub repos, then wants to register them locally, recover mistakes and **review, commit and push from Android**. Skip remote browsing and clone-on-demand. Automatic local checkpoints are recommended; automatic remote publication is not approved.
- Read the original `Relay-Astra-Handoff.md` and inspect `ui/01-core-workflows.png` and `ui/02-review-history-host.png` before design changes. These are **untracked owner materials** in this checkout: preserve them, don't stage them. They won't travel with a Git clone. If missing, ask the owner for them. Check for new `AGENTS.md` instructions.
- Read [README](README.md), [Pi decision](docs/adr/0001-agent-backend.md), [security](docs/security.md), [runbook](docs/runbook.md), [v1 API](docs/api.md) and [Android guide](android/README.md). Keep the native Compose UI and Pi RPC approach. Don't restart the Phase 0 evaluation.

## What works and what doesn't

| Area | Evidence and limits |
| --- | --- |
| Fedora supervisor | Node 24.18.x, TypeScript/Fastify, SQLite, bearer auth, idempotent launches, bounded queue, cancellation, ordered REST/WebSocket replay, interruption recovery. Pi 1.9.0 RPC reopens each agent's JSONL on follow-up. No automatic interrupted-command resume. |
| Pixel 10 / GrapheneOS API 37 | Installed debug APK. The owner verified scripted Pi launch, tool output, background/reconnect, follow-ups, two simultaneous sessions and independent stops. Native settings, agent list, launch and detail screens on that build. The 2E and 2G screens are not installed. |
| Local inference | The owner confirmed Llama 3.1 and the Qwen pair configuration on the Pixel. Both Qwen 3.5 4B and 9B passed local tool and follow-up checks. Ollama 0.33.3 on loopback, thinking disabled, **one live worker**. Don't claim concurrent live inference or cloud-provider verification. |
| Current boundary | Only `scratch` for normal daemon/Pi execution, a throwaway Git directory with a bundled README and `fixture_read`. An agent can describe code but **cannot edit or run it**. No daemon Podman, project registration, recovery, real diffs, commit or push API. |
| Phase 2A probe | Separate operator test only. Read-only, write, reopen, cancellation, timeout and simulated orphan cleanup passed with the pinned local `python:3.13-slim` image, no container networking, SELinux enforcing. No aggregate workspace quota or service deployment. |
| Phase 2B library | Synthetic host-only bundle import into a private bare repo, one `relay/<UUID>` branch and independent working files per agent. Exclusive writer marker survives process loss. Used by the 2D proof, not the daemon. |
| Phase 2C library | Verified baseline, periodic and final snapshots for the 2B registry. Offline reconciliation and restore into fresh comparison directories. Synthetic tests only, not a persistent service, live runner or backup. |
| Phase 2D proof | Scoped Pi extension over inherited fd 3, host-approved read-only and project-write bindings, checkpointed edits and terminal read-only test stage. All three scripted turns passed in rootless Podman 6.2.1 on disposable fixtures, not in the service. |
| Phase 2E proof | Separate mock invocation, bounded in-memory changes and durable review receipts. Compose project/environment/profile selection, review, message editing and explicit decisions. No Git effects or 2D workspace access. Offline tests and builds only. |
| Phase 2F proof | Host-only review of verified final checkpoints and all outgoing commits. Real local ref updates and file-only pushes to a separate disposable bare Git repository. No GitHub or external transport. |
| Phase 2G integration | Separate mock only. Native Android status, outgoing history, preview and confirmation against real run-bound checkpoints, Git commits and local pushes. Verified over a JVM-to-Fastify pipe, not on a device. Fixed synthetic batch, no project tests or Pi. |

**Temporary runtime, not an installation:** at handoff the last `relay-pi-smoke.service` Qwen test started 2026-12-27 14:49:12 EST and was due to expire at 16:19:12 EST. It uses a dynamic `relay` user. Stopping or expiry deletes `/run/relay-pi-smoke`, including all test workspaces and sessions. Never put real work there. `server/.relay/mock/` is separate private development state; don't read, rotate or commit credentials. `.relay/releases/` holds ignored stages, not live data.

If runtime status matters, inspect `date`, `systemctl status relay-pi-smoke.service`, `tailscale serve status --json` (including `Foreground`) and `ss -ltn 'sport = :8080 or sport = :8787'`. Do not restart or replace anything by default. The operator prefers HTTP/WS **inside encrypted Tailscale**: personal debug APK pinned to one workstation IPv4, port 8787 and VPN-bound sockets; release builds require HTTPS. Keep bearer auth and Android Keystore. Existing grants were broad: only the temporary [Pixel gate](deploy/pixel_serve.py) with Serve PROXY v1 was tested, not direct forwarding, permanent access or Funnel. Use the runbook for separately approved tests. QR enrollment is planned, not implemented.

## Phase 2A — completed feasibility test (developer account only)

The approved image remains in rootless storage; no containers or fixtures remain. See the [probe runbook](docs/sandbox-probe.md) for exact IDs, checks and rollback. Do not pull again or change accounts/services without authorization. Original scope:

1. Establish the regression baseline below. Inspect installed Podman (previously 6.2.1), rootless user/sub-ID mappings, SELinux, cgroups, available **local** images and storage. Check what inspection may initialize before doing it. No automatic pulls or global configuration changes. If there is no usable approved image, test the command builder with fixtures and report the blocked integration check.
2. Design a small server-side sandbox runner separate from `workspace.ts` and `rpc.ts`. Use a fresh synthetic project and fake worker, fixed approved image identity and commands, no model or phone required. Exercise read-only first; allow writes only to a disposable test mount. Never run untrusted commands on the host, even on startup failure.
3. Prove isolation with positive **and** negative tests: permitted read; read-only write rejected; controlled write/test succeeds only on the writable copy; no access to sibling/host sentinels, shared Git state, secrets, host sockets or network. Cover path traversal, symlink/hardlink escape, resource limits, cancellation, orphan cleanup and recreation over retained files. Keep SELinux enforcing. Never relabel the owner's checkout.
4. Record exact commands, results, missing protections and cleanup. Do not expose a new execution profile to Android yet. Rollback must leave Phase 1 usable: remove only containers and disposable fixtures created by the test; no global prune/reset or deletion of user state.

**Before deployment:** prefer a separate unprivileged runner with dedicated mappings, persistent quota-backed storage and cgroup delegation. The smoke unit's `DynamicUser`, hidden home, `NoNewPrivileges`, device and cgroup restrictions are not a proven rootless Podman environment. Check persistent storage, UID/GID mappings, namespace helpers, runtime directories, SELinux labels and limits under the intended identity. A developer-user test is not proof for the service. Propose an isolated runner or dedicated account if needed; don't silently drop hardening or grant a runtime socket to Pi.

## Phase 2B — completed synthetic registration and workspace proof

Read the [project workspace runbook](docs/project-workspaces.md). An owner-initiated single-branch bundle avoids giving the service desktop access. The tests simulate a completed private handoff, not a deployed transfer helper. The versioned records, bare repository and exclusive writer marker are outside `agents/<UUID>/files`. Keep incomplete or interrupted state for inspection. Never treat a stale marker as permission to retry. No live registry, service changes or prior permission to import real data.

## Phase 2C — completed synthetic recovery proof

Read the [recovery runbook](docs/recovery.md). New v2 workspace records require a verified baseline. `runBatches` checkpoints every completed batch and on settlement, including thrown failures and cooperative stops. Quiescence is a caller obligation: do **not** let a real tool return before all writers have stopped. Failed protection or process loss blocks new writes. Reconcile offline only after checking for surviving workers. Never auto-promote pending bytes, remove markers or replay commands. Restore by verified checkpoint ID into a fresh comparison copy, not into `files/`.

Tested on synthetic SHA-1 and SHA-256 trees, including deletion of `files/`, child exit during publication, simulated low space and partial ENOSPC. No real disk exhaustion, power-loss test, runner integration or durable service volume. The 32-point limit, name/ignore exclusions and 16 MiB headroom are fixture choices only. Agree coverage, retention, quota, disk-pressure response and independent encrypted backup/restore before valuable data.

## Phase 2D — completed synthetic coding proof (developer account only)

Use the [coding tools runbook](docs/coding-tools.md). At `0b5e5a4` the approved real CLI, scripted provider and rootless Podman run passed read-only access, an edit, an actual Python unittest in a separate read-only container and a fresh follow-up with the same conversation and file. All three turns reconciled to `ready`. A fresh v3 workspace binds project, agent, base, branch, approved profile and pinned image. Hold the 2C lease across the turn. Check captured bytes before acknowledging edits. Only one active container per run; remove the editor and revalidate before mounting read-only for the terminal test. Confirm complete cleanup before final capture. Retain `writer/container.json` and the fixture if cleanup is uncertain. Never replay commands automatically.

Post-check: zero containers, one retained local image, no test directories left, SELinux enforcing. Type checking, 55 backend tests, 3 deployment tests and both offline scripted Pi integrations passed. Fresh approval is required to repeat real Podman use. No live inference, service changes, daemon registration or phone changes. The developer-account integration does not validate the service identity, aggregate quotas or deployment. Never enable Pi's unrestricted built-ins or expose unverified profiles.

## Phase 2E — completed synthetic review proof (offline)

Read the [review walkthrough](docs/review-demo.md) and [v1 contract](docs/api.md#synthetic-review). Only `npm run review-demo` on the mock offers `review_fixture`, with a private `review-fixture/` state subdirectory. It simulates settled runs on two in-memory examples. No project worker, Podman, inference or Git. The server binds the complete comparison, including hidden bytes, and rechecks the revision before recording one immutable decision. An identical retry returns its original receipt, even after a new run. The Android client revalidates on reconnect; approval requires all pages loaded. No action publishes or sends a follow-up. The demo receipt and synthetic digests **cannot** authorize real Git actions.

Type checking, 74 backend tests (19 review), 3 gate tests and both real CLI integrations with scripted providers and a Podman double passed. Android offline debug and test APK assembly and lint passed (0 errors, 8 existing dependency/manifest warnings); 19 JVM tests passed, 1 opt-in tailnet test skipped. Compose tests compiled only. No phone, service or network changes. On any future upgrade, [snapshot the whole state before first start](docs/runbook.md#recovery-and-rollback); `002.sql` also upgrades scratch databases. Don't point older builds at the migrated database.

## Phase 2F — completed trusted host proof (local fixtures only)

Read the [publication runbook](docs/publication.md). A fresh action-specific review binds a verified final snapshot, project, workspace, branch, tip, message, outgoing history and optional local destination. `keep_working`, `commit_only`, `commit_and_push` and `push_existing` are separate intentions. The sole transport is file-only to a fixed private fixture sibling. A matching key returns its original receipt; a rejected push needs a fresh review and key for the existing commit. Inspect `remote_unknown` before deciding. Never steal `writer/`, replay a command, promote pending data or assume an unacknowledged operation did not happen. Preserve all state for offline inspection if transport cleanup or local publication is uncertain.

Type checking, 90 backend tests including 16 publication checks, 3 deployment gate tests and both scripted Pi integrations passed. SHA-1 and SHA-256 tests verified real receive-pack rejection and exact commit reuse. Covered lost replies, process loss after local ref update, ledger damage, stale reviews, independent agents, unchanged desktop and restore after disposable tree deletion. The scoped coding test used the Podman double. No live inference, real Podman, phone, service, networking, credentials or external publication. No Android or wire changes in 2F.

## Phase 2G — completed local Git integration (synthetic only)

Read the [publication demo](docs/publication-demo.md) and [v1 contract](docs/api.md#local-git-publication-fixture). Only `npm run publication-demo` with explicit mock and a fresh disposable root offers `publication_fixture` and `publication-demo`. Independent private `publication-fixture/` state; pinned synthetic SHA-256 seed, one trusted batch per successful turn, verified final checkpoint bound to the run. Tests honestly report `not_run`. No model, project code, test runner, 2D workspace or real project. Android requires settled replay, fresh status, exact preview and explicit confirmation. The server reserves keys before dispatch and rechecks under writer exclusion. Never resubmit on reconnect. A receipt is historical; read both tips. Preserve uncertain or interrupted state for offline inspection.

Type checking, 99 backend tests (9 new API checks), 3 deployment gate tests and both scripted Pi integrations with a Podman double for coding passed. Android: 28 JVM tests passed including Kotlin API → Fastify → local Git using pipes, 1 opt-in tailnet test skipped. Both debug APKs built, lint 0 errors and 8 existing warnings. Compose tests compiled only. No device, live provider, real Podman, service, network configuration, live credential or external Git use.

## Next, only by agreement

One possible next step is a **test-only** bridge from a scripted scoped coding turn with the Podman double to verified review, including passed, failed and missing test outcomes. Keep it isolated from the fixed 2G batch mock and normal daemon. Do not attach Git authority to the 2E receipt route. The smoke and example units restrict IP access to loopback. Design a separate, scoped publishing identity rather than opening egress for Pi or containers. No GitHub trial without separate approval and a disposable target. No force pushes, default-branch pushes, silent deletion or automatic merges.

Keep later work (History, Host metrics, notifications, input/approval UX, QR pairing and permanent deployment) separate from the first sandbox proof. Ship small usable changes with tests, docs, rollback and local commits.

## Code map and regression checks

- 2B/2C: `server/src/{projects,git-base,project-files,recovery}.ts` and `server/test/{project-fixture,projects.test,recovery.test}.ts`. Eight registration/workspace and thirteen recovery tests. Run `(cd server && node --test test/projects.test.ts test/recovery.test.ts)`.
- 2A/2D: `server/src/sandbox.ts` (shared flags and checks), `server/sandbox-worker.py`, `server/test/{sandbox.test,sandbox-local,local-podman}.ts`. Seven offline probe tests. Use the [probe runbook](docs/sandbox-probe.md) for integration prerequisites and cleanup.
- 2D: `server/src/coding*.ts`, `server/coding-tool.mjs`, `server/coding-worker.py`, `server/test/coding*.ts`. Run `(cd server && node --test test/coding*.test.ts)` and `(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:coding)` for offline checks, **without** the real Podman option.
- Server: `server/src/{config,api,supervisor,workspace,rpc}.ts`, `server/fixture-tool.mjs`, `server/src/{store.ts,001.sql,002.sql}`. Launch scope is persisted and inherited on follow-ups. No real project binding or registry in this database. Add versioned migrations, not edits to old schemas. Preserve the event allowlist and settlement semantics.
- 2E: `server/src/{review,review-demo}.ts`, `server/test/review*.test.ts`, `shared/protocol/{openapi.yaml,changes.schema.json}`. Keep demo fixtures separate from any real snapshots, leases or Git operations.
- 2F: `server/src/{publication,git-base,projects,recovery}.ts`, `server/test/publication.test.ts`. Run `(cd server && node --test test/publication.test.ts)` for real Git between disposable local fixtures. Also included in `npm test`. Use only fresh pinned bare configurations.
- 2G: `server/src/publication-{main,demo,worker}.ts`, `server/test/publication-{api.test,bridge}.ts`, `shared/protocol/publication.schema.json`, Android `Publication*.kt` and `PublicationIntegrationTest.kt`. [Offline test command](docs/publication-demo.md#reproduce-without-a-listener-or-device) requires no listener. No additional SQLite migration.
- Android: `android/app/src/main/java/dev/relay/app/` — `Protocol.kt`, `Forms.kt`, `Review.kt`, `ReviewState.kt` and `RelayViewModel.kt` gate the synthetic workflow. `RelayApi.kt` handles transport; `Timeline.kt` handles replay. Update `shared/protocol/` and contract tests alongside any API change.
- Deployment: `deploy/stage.sh`, `deploy/pi-smoke.sh`, `deploy/ollama.mts`, `deploy/pixel_serve.py`, `deploy/relay.service.example`. The example persistent service was **not** installed.

From the repo root, with the existing local dependencies:

```bash
(cd server && npm run check && npm test)
python3 -B -m unittest discover -s deploy
# Optional: real CLI, dummy loopback model only, not the owner's provider account
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:pi)
```

At the Phase 1 handoff the commands above passed type checking, 10 backend tests, 3 gate tests and the real-CLI/scripted-provider integration. The last full stage also passed a second integration against fake Ollama. `deploy/stage.sh` tests committed files, installs locked dependencies into a new stage and uses a private network namespace. **Don't run `server/test/ollama-local.ts` directly on the host**; its fake endpoint uses port 11434 inside that namespace. See the [Android guide](android/README.md) for Gradle checks; this workstation used `JAVA_HOME=$HOME/.local/lib/jvm/temurin-17` and `ANDROID_HOME=$HOME/Android/Sdk`.

**Approval limits:** prior smoke-test consent is not standing permission. Ask before touching real repositories, reading live credentials, using inference or quota, downloading images/models, changing accounts/services/networking, installing on the phone or publishing anything. Never change the existing Pi installation, disable SELinux, put secrets in logs/URLs/arguments/chat, or push this repository without explicit authorization.
