# Phase 2D — scoped Pi tools (synthetic only)

**2026-12-27 · All three scripted turns passed in real rootless Podman under the Fedora developer account.** Pi 1.9.0 RPC used a scripted loopback provider, not live inference. The service identity was not tested. No coding profile is exposed to the daemon, Android or a live model. `scratch` still offers only `fixture_read`.

## Reproduce without Podman

From the repository root with existing local dependencies:

```bash
(cd server && node --test test/coding.test.ts test/coding-pi.test.ts)
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:coding)
python3 -B -I -S -c 'import ast; ast.parse(open("server/coding-worker.py").read())'
(cd server && npm run check && npm test)
python3 -B -m unittest discover -s deploy
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:pi)
```

Passed on Node 24.18.0 and Git 2.56.1: TypeScript checking, all 55 backend tests including 17 new coding/IPC checks, 3 deployment gate tests, both scripted Pi integrations and Python AST parsing. Both operator launchers rejected `python:latest` before invoking Podman.

- [Scripted integration](../server/test/coding-local.ts): a new synthetic bundle and workspace per profile. Read `21` using the read-only profile. On a different workspace, read, write `src/answer.py`, request the test suite, settle, then start a **new Pi process and runner**. Verify both prior conversation and file contents on follow-up. The script checks the exact tool list at the provider boundary and requires tool results; text alone cannot pass. No provider login or inference. The [double](../server/test/coding-fixture.ts) recognizes only literal fixture operations; it never executes Python, evaluates a model-supplied path or loads project code. Its `passed` result is simulated.
- [Runner tests](../server/test/coding.test.ts) exercise workspace and profile binding, writer exclusion, network/mount policy construction, checkpoint coverage, cancellation, lost replies, unsafe trees, failed protection and ambiguous cleanup. [IPC tests](../server/test/coding-pi.test.ts) use a stub CLI with the real extension, including duplicate IDs, mismatched frames, oversized and overlapping requests, child loss and cancellation with an outstanding dispatch.

## Boundaries and lifecycle

1. The trusted fixture creates a **fresh** [2B workspace](project-workspaces.md) with `createWorkspace(project, agent, profile)`. Its v3 private record and [checkpoint](recovery.md) manifests bind project, UUID, base, branch, exact profile and pinned Python image ID. No profile argument on follow-up. V2 workspaces cannot run tools; v3 cannot use the unscoped fixture writer. No path, profile escalation, command, image, credential, Git action or Podman argument from the model. No v1 protocol, database or service changes.
2. `runCoding` rechecks the binding, Git refs, verified history, coverage and disk headroom under the host policy. An exclusive writer marker spans even read-only runs, including any relabel, all tool calls, cleanup and final capture. The [runner](../server/src/coding-runner.ts) shares 2A's local rootless checks, isolated config and mount/resource flags. It records a fresh nonce in `writer/container.json` **before create**. Require the full container ID, name, label, image and exact workspace bind with expected mode before start and removal. Probe the running environment before launching Pi. New container on every turn; only `files/` mounted at `/work`. A test request replaces the editing container with a separate read-only test container, never two active at once. No agent checkout, Git store, session, IPC channel or recovery storage in the container.
3. The [Pi adapter](../server/src/coding-pi.ts) uses an empty host cwd, isolated temporary HOME and provider configuration, stable per-agent session directory and UUID. A final checkpoint records whether a Pi prompt was accepted; subsequent turns require existing history. A startup failure before Pi accepts a first prompt does not invent a session. No discovered extensions, built-in tools, MCP, project trust, skills, templates or context files. Only the bundled [extension](../server/coding-tool.mjs) and exact profile allowlist. The inherited duplex fd 3 is private to this child, not a network service. Match each request to Pi's `tool_execution_start` ID, name and arguments. Require sequential, unique calls with bounded LF-delimited JSON. Reject malformed calls; never issue tools based on stdout alone. Relay events contain only tool ID, name and status, not arguments or results. The model, conversation files and assistant text can still contain source content. Continue to wait for `agent_settled` and child shutdown; drain in-flight dispatch before releasing the workspace.
4. The host [validates requests](../server/src/coding.ts) and sends only bounded JSON on stdin to a **fixed** `podman exec --interactive` [Python worker](../server/coding-worker.py). Never run that file on the host. The worker rechecks confinement and mount mode, opens each component relative to a directory descriptor without following symlinks and rejects special or multiply linked files. No shell or host fallback. At most 32 tool calls; 128 KiB frame cap, 75 s host abort deadline, 90 s container limit and 20 s per local CLI call. Cleanup can take longer.

| Tool | Scope | Operation |
| --- | --- | --- |
| `project_read` | Both | Read one regular UTF-8 text file, at most 16 KiB, no NUL. |
| `project_write` | `project-write` only | Create or replace a whole text file under an existing directory. Same size limit for input and prior file. Stage privately, preserve owner executable bit and rename. No delete, mkdir, link or chmod tool. |
| `project_test` | `project-write` only | No arguments. Fixed, isolated Python `unittest discover -s tests` with 5 s timeout. Suppress arbitrary stdout/stderr. Return only a bounded status. **Last tool of the turn.** |

Paths are ASCII, relative, up to 256 characters and 16 components; no hidden names, absolute paths, traversal or leading options. Refuse direct writes outside checkpoint coverage, including ignored new files, generated paths and secret-name exclusions. Reserve a final checkpoint slot. Only the fixed idle PID 1 remains at a periodic copy. Wait for each write exec to exit, compare the captured file digest and mode with the requested bytes, reject unrelated changes and publish a verified point **before** replying to Pi. Test discovery can execute arbitrary project code and spawn children. Remove the editing container, recheck coverage, then start a new container with a **read-only** bind and private bounded temp. Remove that entire container before returning the test result or inspecting the tree. Unexpected read-only changes block reuse. A zero test exit is not proof of correctness or honest tests.

Stop does not undo changes. After confirmed teardown capture a final point on success, failure, cancellation or Pi interruption. An interrupted point blocks reuse. A failed capture, unexpected read-only change, new exclusions or uncertain cleanup blocks subsequent writers. Never traverse a possibly active mount for a snapshot. No automatic retry or reattachment.

For the separate [Phase 2F proof](publication.md), the final checkpoint now records the terminal `project_test` status (`passed`, `failed` or `not_run`). Publication of a `project-write` fixture requires success and a passed test on that same final point; an earlier turn's test does not carry over. The publication suite uses the Podman double only. No Git tool or permission is available to Pi. The separate [2H Kotlin-to-Pi integration](coding-publication.md) now binds the supervisor run ID to the final point as well. This is a test injection, not a daemon profile.

## Real integration — developer account only

The operator approved one run at `0b5e5a4`. Preflight confirmed Podman 6.2.1, local rootless operation, SELinux enforcing, seccomp, systemd cgroup v2 controllers and the [2A image](sandbox-probe.md) already present for Linux/amd64. There were no prior coding containers or fixture roots. Exact command from the repository root (**fresh approval required to repeat**):

```bash
image_id=1aa6f25f1b9e3956c73e545a3d8077d93cde4396a8455a7fb29e46842bd3ca13
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:coding -- --podman "$image_id")
```

Observed three `local Podman` passes using four sequential containers, networking disabled, with private `:Z` relabeling of only the synthetic working trees:

1. **Read-only turn 1:** only `project_read` offered. Read `21` from `src/number`.
2. **Project-write turn 1:** read `21`, create and checkpoint `src/answer.py` with `answer = 2 * 21`, remove the editing container, then run the actual Python unittest asserting `42` in a fresh read-only container. `project_test` returned `passed` after removal.
3. **Project-write turn 2:** a new Pi process and fresh container saw the prior conversation and retained answer file. All turns verified tool events and reconciled to `ready` with no writer marker.

Afterward, the isolated Podman `ps --all --no-trunc --filter=label=dev.relay.coding` check found no matches. `info` reported zero containers and one retained image. No `/tmp/relay-coding-*` or `/tmp/relay-2d-*` directories remained. SELinux was still enforcing. No image pulls, live credentials, service changes or host networking changes.

The 2D cancellation and failure-injection cases used doubles, not the live container path. If a check fails, stop; do not weaken it or substitute a host tool. Neither the developer user nor a scripted provider validates a hardened service runner. No aggregate quota, service deployment, real project, live inference, Android review, publication or disk-loss protection. Keep the [ADR](adr/0002-sandbox-recovery-and-git.md) and [security](security.md) gates.

## Cleanup and rollback

Normal runs remove only their own verified containers and synthetic temporary roots. On interrupted or ambiguous real cleanup, preserve `/tmp/relay-coding-*/` and `/tmp/relay-2d-*/` **for that invocation**. Wait for the CLI and worker deadlines, verify all prior writers are stopped, then inspect its private `<profile>/service/agents/<UUID>/writer/container.json` and v3 `record.json`. Use the recorded nonce to locate the exact container, not a guessed prefix:

```bash
/usr/bin/podman --remote=false ps --all --no-trunc --filter="label=dev.relay.coding=$nonce" --format='{{.ID}}'
/usr/bin/podman --remote=false container inspect --format '{{.ID}} {{.Name}} {{.Image}} {{index .Config.Labels "dev.relay.coding"}} {{json .Mounts}}' "$id"
```

Require one full ID, `relay-2d-<nonce>` name, matching nonce label, pinned image and only the expected `files/` bind (`rw` only for recorded mode `rw`; `ro` for `ro` and `test`). Only after verification remove that full ID using `/usr/bin/podman --remote=false rm --force --time=1 "$id"`. Verify `container exists` exits **1** and no matching container remains. If ambiguous, stop. Preserve incomplete or changed files for inspection; retire only explicitly confirmed synthetic directories after checking ownership and absence of mounts. Never prune, reset, delete user data, clear a stale writer or resume a command automatically. Nothing was installed; no service restart, credential rotation or phone change is needed to keep using `scratch`.
