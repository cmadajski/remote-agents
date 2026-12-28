# Phase 2H — scripted Pi to local Git, through the Kotlin client

This is a **test-only bridge**, not a new daemon mode. It connects the [2D scoped Pi tools](coding-tools.md), [verified checkpoints](recovery.md), [2F publisher](publication.md) and [2G Android review](publication-demo.md). It exercises real Pi RPC, SQLite, Git and the Kotlin protocol and state machine; **the model is scripted, Podman is a double and test results are simulated**. No inference, host Python execution, real project, Git credential, phone, APK installation or external push.

## Reproduce

Use the installed Linux dependencies, Pi 1.9.0, Node 24.18+ (24.x), `/usr/bin/git`, [JDK 17 and Android SDK](../android/README.md#build). From the repository root:

```bash
# Offline invariants and auth, including a deterministic substitute for the Pi driver
(cd server && npm run check && node --test test/coding-publication.test.ts test/publication*.test.ts)
# Kotlin/OkHttp → Fastify → real Pi CLI → tool double → verified local Git
(cd android && RELAY_PUBLICATION_E2E_NODE="$(command -v node)" \
  RELAY_CODING_E2E_PI="$(command -v pi)" ./gradlew --offline :app:testDebugUnitTest \
  --tests dev.relay.app.PublicationIntegrationTest --rerun)
```

The second command must report **two executed, zero skipped** in `android/app/build/test-results/testDebugUnitTest/TEST-dev.relay.app.PublicationIntegrationTest.xml`. Both absolute executable paths are opt-ins. Without the Pi path the new test skips, never substitutes a real provider. Kotlin uses the [same pipe transport as 2G](../server/test/publication-bridge.ts) for Relay requests. The only network listener used by the coding test is a scripted provider on an ephemeral IPv4 loopback port with a generated credential and isolated temporary Pi home. No Relay socket, user configuration, pairing or live secrets.

## What is exercised

The [fixture](../server/test/coding-publication.ts) creates a fresh SHA-256 project and a separate bare destination. Only an injected in-process test adapter can advertise `coding_fixture`. It cannot be combined with Pi daemon mode, `review_fixture` or `publication_fixture`. The externally visible adapter stays `mock`. The prompt is recorded in Relay history, but the five actual Pi prompts and tool sequences are predetermined by the test. No process arguments, test result, file path, profile escalation or Git action come from the phone. The host verifies the model sees only `project_read`, `project_write` and `project_test`, receives the scripted tool responses, and reopens the same Pi conversation across processes.

| Turn | Tool sequence and verified result | Review consequence |
| --- | --- | --- |
| 1 | Read `src/number`, write `src/answer.py`; no test | Inspect the actual checkpointed addition. No commit or push. |
| 2 | Reopen the file, simulated test fails | Failed run, same protected changes, inspect only. |
| 3 | Reopen and pass the simulated suite | Fresh review and explicit `commit_only`; remote branch still absent. |
| 4 | Reopen without a test | A previous pass and even a matching local commit are insufficient. Old preview is stale; no push. |
| 5 | Reopen and pass again | Review the full outgoing commit, confirm `push_existing`, verify delivery of the identical local ID. |

The Kotlin check also verifies incremental tool events, failed versus successful settlement, terminal run history and no active/queued worker left. The server suite separately checks action rejection, profile mismatches, changed revisions, original receipts after later runs, destination contents and unchanged synthetic desktop and default branch. The model cannot publish. No code from the example is executed outside a container: this test never executes it at all.

## Limits and rollback

A run-bound v3 checkpoint includes the supervisor run ID and terminal test result. The host independently verifies its profile and outcome on status, preview and confirmation under writer exclusion. Only status can inspect a verified failed coding turn. This does **not** let the v2 2G batch bypass a v3 test requirement. All decisions remain explicit. There is no automatic replay, merge or deletion of real work. Only test-owned temporary roots are cleaned after shutdown. The injected script's counter is in memory, not a persistent resume mechanism. Controller restart, service-account containment, aggregate quotas, live project registration, real-device access and production publication are separate checks; the [developer-account Podman result](coding-tools.md#real-integration--developer-account-only) did not test these five turns.
