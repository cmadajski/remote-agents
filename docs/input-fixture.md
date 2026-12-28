# Phase 2K — one synthetic Pi confirmation

**Test only.** Can Relay wait for an explicit decision, deliver it to the right Pi process and survive disconnects without sending it twice? The only question is **Show the synthetic station name?** The possible tool results are the literal `Summit` and `Withheld`. No files are read by the tool. This is not a permission system or approval for other tools. The [Compose dialog](#phase-2m--fixture-only-compose-dialog) is for this fixture alone.

## Reproduce

With the existing Linux server dependencies and Node 24.18.x, from the repository root:

```sh
# Fastify injection, SQLite, an adversarial child speaking JSONL and injected WebSockets
(cd server && npm run check && node --test test/input.test.ts)
# Optional: installed Pi 1.9.0 and a temporary scripted loopback provider
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:input)
```

The [offline tests](../server/test/input.test.ts) are included in `npm test`. They inspect the actual response frames, not just assistant text. Two agents deliberately get the same private Pi dialog ID. Test strict scope and auth, duplicate and competing answers, a follow-up, WS disconnect and backfill, expiry including a delayed timer, stop, shutdown, child loss, cold recovery and retries across restart. Malformed, unsupported, overlapping and out-of-order requests fail closed. One simulated fault loses the HTTP result and the child **after** sending; another loses control **after recording but before sending**. Neither permits another dispatch.

The [real CLI test](../server/test/input-local.ts) uses a fresh private HOME, agent directory and sessions, no discovered extensions or built-in tools, one [explicit test tool](../server/test/input-tool.mjs) and a fixed script on an ephemeral IPv4 loopback port. No Relay listener. The script verifies the sole tool offered, conversation length and actual tool result at the provider boundary: approved first turn → `Summit`, denied follow-up → `Withheld`, stop during the third question → cancelled without another result. No inference, live provider account, real project, Podman, Git operation, phone or installation. Do not substitute an existing Pi home or live provider.

## Boundary and lifecycle

- Only a test can inject the [adapter](../server/src/input-fixture.ts) into a plain mock with `mock/fixture`. No flag, environment setting, prompt or API enables it. [Wire contract](api.md#synthetic-pi-confirmation). The caller's prompt is history only; Pi gets a fixed test prompt. Ordinary `scratch`, even on this mock, still rejects extension UI. No combination with the review, publication or coding fixtures.
- The trusted, pinned Pi worker must accept the prompt and start exactly one argument-free `station_preview`. Only its exact `confirm` record is recognized, without a Pi-side timeout or extra fields. This is **not** authentication of an extension by its text. Pi and the loaded tool have to be trusted. No `select`, free text, editor, notifications, other extension actions or generic RPC passthrough. Require the matching tool end, successful assistant stop and `agent_settled` before claiming normal success. Success can mean the tool correctly **withheld** the name.
- One live responder per run. Keep the scheduler slot and `running` state while waiting. A committed `input.requested` event carries a fresh Relay UUID, fixed action and UTC deadline, never Pi's private dialog ID, title or message. Relay enforces at most 30 seconds from receipt, checking wall and monotonic time at answer and again before writing. A timeout attempts `cancelled: true` and fails the turn. A stop revokes the responder and uses ordinary Pi abort; the tool observes its abort signal. Closing a client socket does neither.
- A decision consumes the live responder. Commit the `input.resolved` event and global retry key together **before** writing `confirmed: true` or `false` to that child. Pi's [extension UI protocol](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/rpc-extension-ui.md) has no command acknowledgement for this response. A recorded decision means **zero or one dispatch**, not proof of delivery. Never resend to recover a lost response. A prior decision cannot resolve a later turn, authorize Git, expand scope or resume a worker.
- A failed or lost worker with a pending question gets an interrupted resolution; normal stop gets a cancelled resolution. Cold reconciliation closes any orphan question in the same SQLite transaction as run settlement. No live responder is restored. No migration: the existing event journal and key table retain the decision. Only the test-owned temporary roots are retired on shutdown. No daemon, device, network configuration or service rollback.

## Phase 2L — Kotlin replay and explicit answers

The [headless Kotlin client](../android/app/src/main/java/dev/relay/app/InputSession.kt) uses the existing [RelayApi](../android/app/src/main/java/dev/relay/app/RelayApi.kt) and timeline. The test catalog entry is excluded from the app's available projects. Only an authenticated v1 mock with replay and `input_fixture` as its sole fixture can arm a question.

With [Android build prerequisites](../android/README.md#build) and the server dependencies above, from the repository root:

```bash
# JVM state and HTTP checks only; no Pi, server or listener
(cd android && ./gradlew --offline :app:testDebugUnitTest --tests dev.relay.app.InputSessionTest --rerun)
# Kotlin / OkHttp → Fastify injection → real Pi 1.9.0 → scripted provider
(cd android && RELAY_PUBLICATION_E2E_NODE="$(command -v node)" RELAY_INPUT_E2E_PI="$(command -v pi)" \
  ./gradlew --offline :app:testDebugUnitTest --tests dev.relay.app.InputIntegrationTest --rerun)
```

Check `android/app/build/test-results/testDebugUnitTest/TEST-dev.relay.app.InputIntegrationTest.xml` for **one executed, zero skipped**. Both absolute paths are required. `RELAY_PUBLICATION_E2E_NODE` selects the [shared pipe transport](../server/test/publication-bridge.ts); the input test passes only the **input** Pi opt-in to its child. No publication fixture or Git action. No Relay socket or live credentials. Only the scripted provider listens on ephemeral loopback. The integration drops the recorded denial response before OkHttp sees it. Kotlin recovers `deny` by reading the journal and cancels the pending third turn. The [script](../server/test/input-script.ts) independently verifies the two tool results. Check the older [2G](publication-demo.md) and [2H](coding-publication.md) pipe tests separately or run the full JVM suite, including [2O](#phase-2o--scripted-pi-through-the-detail-stream), by setting the Node path and both Pi opt-ins in Gradle's environment.

- One `InputSession` per client and agent, single caller thread. `refresh()` checks health and scope, then reads contiguous events through the snapshot **and any higher page watermark**, at most 32 pages per refresh. No partial refresh can arm a response. Reject gaps, regressing watermarks, malformed dialogs and mismatched snapshots. Keep no disk cache. A new client starts at sequence zero.
- The current run must be running, and its last event must be a valid `preview_station` request immediately following `station_preview`. Validate the deadline against the event time and check the client clock again at submission. The host remains authoritative. `disconnect()` invalidates both the displayed question and any in-flight refresh. A new read gives a new display identity even for the same UUID.
- `answer()` accepts only that exact display instance and an explicit `approve` or `deny`. The authenticated POST is one-shot. No reconnect, error or timeout triggers a write. An ambiguous I/O failure permits only an explicit identical retry with the original key while the same request is still pending after refresh. A rejection, malformed response or recorded `204` does not reopen it. Only replay reports the resolution; `run.settled` reports the run outcome.
- This proves REST replay and client logic, not WebSocket lifecycle integration on Android, device UI, clocks in sync or real permissions. The pipe test retires its temporary server root. No installation, server migration, state conversion or rollback required.

## Phase 2M — fixture-only Compose dialog

[StationControl](../android/app/src/main/java/dev/relay/app/StationControl.kt) connects 2L to the existing agent detail monitor. Only an already-open `input-demo` agent with the exact profile, model, no environment and isolated mock capability qualifies. No launch or follow-up control for this project. The test harness drives turns. The normal daemon still does not offer this project, and the pipe tests do not expose a phone endpoint.

1. The detail stream is a **hint**, not approval authority. At connection and on a request, resolution or settlement, check a fresh REST replay independently. Require the same agent, run, state, contiguous cursor and complete tail question, including ID and expiry. The only allowed action is `preview_station`. No title, message, prompt or choice label supplied by Pi is rendered in the dialog.
2. **Review station question** opens a scrollable dialog showing the local expiry time and fixed consequence. **Not now**, Back and dismissal send nothing. **Approve once** and **Deny** apply only to this display instance. Stop still targets the run, not the question. The dialog is neither saved nor restored on rotation.
3. Leaving detail, backgrounding, a stream gap, reconnect, new activity, stop or expiry revokes the offer. Check the deadline again on click. A late read or POST cannot restore an old dialog. A write already dispatched can still finish. Reconnect checks the journal; an unconfirmed I/O failure with the exact request still pending offers only an explicit matching retry. **Recorded** does not imply Pi received a decision or completed successfully.

The [JVM checks above](#phase-2l--kotlin-replay-and-explicit-answers) exercise matching timelines, expiry, stale clicks, cancellation of offers during slow reads and sends, and ambiguous retries. The 2L scripted Pi pipe test also runs the controller, using REST as a stand-in for the live detail. It does **not** exercise the Android WebSocket or activity lifecycle directly. Build the [Compose interaction tests](../android/app/src/androidTest/java/dev/relay/app/StationPanelTest.kt) without a device:

```sh
(cd android && ./gradlew --offline :app:assembleDebug :app:assembleDebugAndroidTest :app:lintDebug)
```

This compiles but does not run the instrumentation tests. Execution, rotation, backgrounding, large-font and TalkBack acceptance on a device remain separate operator-approved checks. No daemon, credential, deployment or database change. Close the test and retire its temporary state as in 2L.

## Phase 2N — offline detail stream

Run the eight [detail stream tests](../android/app/src/test/java/dev/relay/app/DetailStreamTest.kt) from the repository root with the existing Android build dependencies:

```sh
(cd android && ./gradlew --offline :app:testDebugUnitTest --tests dev.relay.app.DetailStreamTest --rerun)
```

The Android ViewModel owns [RelayState](../android/app/src/main/java/dev/relay/app/RelayViewModel.kt) in `viewModelScope`. The JVM tests run that same monitor on a single caller thread, using synthetic credentials, intercepted HTTP and a scripted `WebSocket.Factory`. They exercise the production upgrade request, listener, JSON decoding, replay, foreground transitions and decision path. The socket double calls the listener directly; it does **not** test a wire handshake, TLS, a real Android activity, Compose or the server. The separate 2L pipe test still uses REST with real scripted Pi.

- A REST page can advertise a newer `latestSeq` than the snapshot. A skipped WebSocket sequence or an unsupported question can also prove that the displayed request is no longer the tail. For `input-demo`, keep that target across reconnects without moving the applied cursor or replacing the snapshot state. Backfill through it before upgrading again. An older snapshot or page cannot erase the gap. Overlapping events count once.
- The checks cover rejected upgrades, binary frames, stale taps, late reads after backgrounding, resolution before settlement and a disconnect with a POST in flight. If the reply is lost, replay can show a denial without another write. If the request is still pending, retry requires a fresh tap for the same decision and key. Scratch never starts station verification.

No Node or Pi opt-in, real credential, listener, DNS, device, storage write or host setup for these tests. State is in memory and discarded at test exit; no migration or cleanup required.

## Phase 2O — scripted Pi through the detail stream

The [stream integration](../android/app/src/test/java/dev/relay/app/InputStreamIntegrationTest.kt) runs the 2N `RelayState` monitor against actual Fastify `injectWS` and `inject` requests, not a second REST timeline or synthetic callback script. Use the 2L prerequisites and installed Pi 1.9.0. From the repository root:

```bash
# Offline transport checks using the scripted RPC peer; no Pi required
(cd server && node --test --test-name-pattern='JVM stream' test/input.test.ts)
# Absolute paths opt into real Pi RPC with the temporary scripted provider
(cd android && RELAY_PUBLICATION_E2E_NODE="$(command -v node)" RELAY_INPUT_E2E_PI="$(command -v pi)" \
  ./gradlew --offline :app:testDebugUnitTest --tests dev.relay.app.InputStreamIntegrationTest --rerun)
```

Check `android/app/build/test-results/testDebugUnitTest/TEST-dev.relay.app.InputStreamIntegrationTest.xml` for **one executed, zero skipped**. This is separate from `InputIntegrationTest` in 2L.

1. The harness launches the fixture. The detail monitor backgrounds while the first question is open, disconnects and verifies the same request again. A stale tap sends nothing. Only the fresh approval releases `Summit` to the script.
2. The harness starts the next turn while detail is live. Require a matching `input.requested` WebSocket frame. Drop the recorded denial's HTTP `204` before the app sees it. Replay and another foreground cycle show denial without resubmission. The script gets `Withheld`.
3. Require another live request frame. Stop through the app's run-bound cancellation path. Check the six POSTs (one launch, two follow-ups, two answers, one stop), the terminal notices and the final timeline against fresh REST replay from zero.

The [JVM transport](../android/app/src/test/java/dev/relay/app/FixtureBridge.kt) serializes commands with monotonically increasing IDs. The station test and the [separate publication tests](publication-demo.md#phase-2p--publication-through-the-detail-stream) reuse the [stream commands](../server/test/fixture-streams.ts) in isolated processes, never the same host or capabilities. Each `OPEN` forwards the app's path, cursor and authorization header to Fastify; its ID identifies that socket. `DRAIN` reads only queued WebSocket text frames, not the database or REST. Each queue holds at most 32 frames and 512 KiB total. Overflow discards the queue and disconnects. `CLOSE` retires both injected peers for that ID, never a replacement. Shutdown closes remaining streams, stops the worker and removes the temporary root.

This is test code only. No Relay listener, real credential, device, production API or database change. Only the scripted provider uses ephemeral loopback. The JVM socket double delivers real injected frames to the app listener but does not test network transport, TLS, Android lifecycle callbacks or Compose rendering.
