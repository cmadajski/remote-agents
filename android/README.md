# Relay for Android · Scratch and synthetic review

Standalone Kotlin / Compose client for a single private Relay v1 host. The host owns the agents. The bottom bar has **Agents**, **Projects**, **History** and **Host**. Launch, agent detail and settings are separate screens, with opt-in **Review changes** and **Review local Git** for synthetic projects. There is no embedded VPN, provider integration, shell, writable workspace or background service.

## Build

Open `android/` as the Gradle project, or run the commands below from `android/`.

- Use a **full JDK 17** (`JAVA_HOME` and `javac`), not a Java 25 runtime. Use the same Gradle JDK in Android Studio.
- Provide an existing Android SDK with **Platform 36** and **Build Tools 35.0.0**. Set `ANDROID_HOME` or use `sdk.dir=/absolute/path/to/sdk` in ignored `android/local.properties`. SDK auto-download is disabled. Platform Tools (`adb`) and a device/emulator running API 28+ are needed for device checks.
- Pinned Gradle 8.13, Android Gradle Plugin 8.13.2, Kotlin/Compose compiler/serialization plugin 2.2.21, Compose BOM 2025.10.01. Minimum SDK 28, target/compile SDK 36. First build needs access to Gradle distributions and dependency repositories.

```sh
java -version
javac -version
./gradlew :app:testDebugUnitTest :app:assembleDebug :app:lintDebug
# With an authorized test device/emulator:
./gradlew :app:connectedDebugAndroidTest
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The debug APK is for testing, not production distribution. The official [Gradle v8.13.0 wrapper](https://github.com/gradle/gradle/tree/v8.13.0) is included; no global Gradle is needed. Check the JAR against [Gradle's published checksum](https://services.gradle.org/distributions/gradle-8.13-wrapper.jar.sha256):

```sh
printf '%s  gradle/wrapper/gradle-wrapper.jar\n' 81a82aaea5abcc8ff68b3dfcb58b3c3c429378efd98e7433460610fecd7ae45f | sha256sum -c -
```

`gradle/wrapper/gradle-wrapper.properties` pins the [binary ZIP SHA-256](https://services.gradle.org/distributions/gradle-8.13-bin.zip.sha256), checked when the wrapper downloads it.

## Optional HTTP debug build

Default builds use HTTPS only. To opt in to HTTP and WS for **one workstation**, run from `android/` on that workstation with Tailscale connected:

```bash
ip=$(tailscale ip -4) && test -n "$ip" && \
  ./gradlew -PrelayTailnetIp="$ip" :app:testDebugUnitTest :app:assembleDebug && \
  adb install -r app/build/outputs/apk/debug/app-debug.apk
```

This APK contains the workstation's tailnet IPv4, **not a token**. Don't distribute it. The only allowed HTTP origin is prefilled on first setup: that literal IP on port 8787. No HTTP hostnames, proxies, redirects or fallback to a physical network. The debug client checks the active VPN, its address and route on each request or reconnect, then uses VPN-bound sockets. Android cannot establish from these checks alone that the selected VPN is Tailscale. Confirm that yourself. See [temporary Serve setup and rollback](../docs/runbook.md#temporary-http-over-tailscale). Rebuild if the workstation's IP changes. Release builds remain HTTPS-only.

## Connect and use

1. Use the phone's existing private network connection to an operator-approved host. Start with the host's **mock** adapter. Normally use a valid, trusted TLS certificate, or explicitly choose the debug tunnel above.
2. Enter the trusted **origin only** (`https://` + hostname, optionally `:port`, or the pinned debug origin), not `/api/v1`, a URL containing a token, or a WebSocket URL. Enter the Relay bearer token alone, without `Bearer `. **Test & save** verifies authenticated v1 health before saving. A new host needs a freshly entered token.
3. Verify the host and adapter. **Mock · test only** is a fixture, not model inference. **Pi · fixture tool only** may involve external model access and charges; use only with explicit authorization. In the [scripted Pi test](../docs/runbook.md#temporary-pixel-test-with-the-real-pi-cli), the sole model **Pi • scripted test only** (`relay-fixture/stations`) uses local scripted replies despite the standard Pi warning. Select a registered scratch project and an offered model, then enter a nonblank prompt of 1–8000 characters. No real project write access is offered.
4. Tap an agent to see plain-text output, activity, errors and settlement. **Stop** needs confirmation; cancellation is a request, not rollback. **Send follow-up** is explicit and available only after `run.settled` for the current succeeded, failed or cancelled run. Interrupted runs cannot be resumed here.
5. To change credentials, use **Settings → Test & save**. **Forget connection** removes local credentials and in-memory drafts; uninstall with `adb uninstall dev.relay.app` if desired. Neither action stops host agents, deletes host history nor revokes the host credential. Revoke or rotate it separately on the host.

The saved origin and token are one AES-256-GCM record in app-private no-backup storage, encrypted with an Android Keystore key. The app disables redirects, backups and screen capture. REST and WebSocket upgrades use `Authorization: Bearer …` headers only and no request logging. TLS validation is unchanged for HTTPS; HTTP in the opt-in debug build relies on Tailscale for encryption. Don't place secrets in prompts, Gradle properties, URLs or source files.

## Phase 2E · Synthetic review

Only an authenticated mock advertising `review_fixture` offers **Greetings · review demo**. See the [separate mock walkthrough](../docs/review-demo.md). On **New agent** select the project, an offered environment and profile, the mock model and a test prompt. These are examples, not execution permissions: **Demo write** shows simulated changes, **Demo read** shows none. Choose Python for an approvable example, Assets for blocked approval. No real tests, Git activity or backups take place.

After successful settlement, open **Review changes** from detail. Check the agent branch, base, tip, simulated tests, checkpoint and excluded paths. Expand the ID row or individual files. Load the remaining pages, inspect the changes and edit the proposed message. **Approve** requires a nonblank proposal, every page loaded and the host's approval checks. **Reject**, **Request changes** and **Keep working** also require confirmation. Each records a single decision for that revision, retains work and sends no prompt. Back returns to the same detail and draft. Send a follow-up separately to get a new review.

Rotation and same-revision refresh preserve the proposal, loaded files and any ambiguous request key within the open agent. After disconnect, retry the connection and check the receipt. A changed run or revision invalidates the draft and confirmation. A conflict requires an explicit refresh and inspection, never automatic resubmission. No local disk cache of reviews. **Commit only** and **Commit & push** are separate actions in a different fixture, not meanings of Approve. See [ADR 0002](../docs/adr/0002-sandbox-recovery-and-git.md).

## Phase 2G · Review local Git

Only the separate `mock` advertising `publication_fixture` offers **Greetings · local Git demo**. The host makes fixed synthetic edits and real checkpoints. No model, project tests or external push. After successful settlement and replay, open **Review local Git**. Inspect the branch, full tips, checkpoint and expandable changes. Edit the proposal, preview one action, inspect every outgoing commit and destination if pushing, then explicitly confirm. All Git effects are in disposable repositories on the test host. Back preserves the agent's follow-up draft.

A receipt is historical. Only a fresh status read can establish delivery. Disconnect, changed scope or a new run invalidates the preview. The app checks status after confirmation, on reconnect or after an ambiguous failure; it never replays a confirmation automatically. If a matching receipt is absent, an explicit identical retry after a new preview can reuse the in-memory request key. After rejection, use **Push existing to local fixture** with fresh confirmation, not another commit. On uncertainty see the [walkthrough and offline Kotlin-to-Git test](../docs/publication-demo.md). Publication responses have a separate 512 KiB cap. No device or listener is needed for that test.

## Phase 2H · Scripted coding integration

The [Kotlin-to-Pi test](../docs/coding-publication.md) is the only end-to-end host offering **Answer · scripted Pi test**. It uses a scripted loopback provider, temporary synthetic workspaces and a Podman double. The review explicitly labels simulated tests. A failed turn permits inspection only; missing tests block commit and push even after a previous pass. No normal daemon, real repository or device access.

## Phase 2I · Projects, History and Host

- **Projects** shows the host's supported catalog and active counts from the latest 50 agents. Select a project to prefill a new launch. If an existing draft or retry would be overwritten, continue that draft instead. No repository browser, registration or filesystem paths.
- **History** lists settled runs, including individual follow-ups. Filter by state or project; load older pages and search loaded titles locally. Refresh from the top to see newly settled runs. Tap a row to fetch the **current** conversation for its agent. This neither restores a past run nor replays a command. Back returns to the loaded history.
- **Host** shows the configured adapter, worker counts and sampled CPU, memory and state-filesystem readings. Unavailable readings are not zero, cached readings are not live, and reachability is not provider or VPN health. Read the [measurement and privacy notes](../docs/dashboard.md). The screen offers no service controls. Older hosts without the matching capabilities remain usable.

## Phase 2L · Confirmation client test

The [Kotlin confirmation check](../docs/input-fixture.md#phase-2l--kotlin-replay-and-explicit-answers) exercises `InputSession` and `RelayApi` against a test-only Pi fixture. It requires an explicit decision for a current, replayed station question. The check covers expiry, stale decisions, a lost reply, denial and cancellation. No input project in the launch UI, live approval permissions or phone changes. The real-CLI integration requires separate Node and Pi path opt-ins; ordinary JVM tests use in-memory transports.

## Phase 2M · Fixture-only confirmation dialog

Only on an existing `input-demo` test agent, **Review station question** appears after the live detail and a fresh authenticated replay agree on the exact pending request. **Approve once** lets the fixed tool return the synthetic station name to the scripted provider. **Deny** withholds it. **Not now** dismisses without answering. The local deadline, backgrounding, connection loss or new activity closes the dialog. A new display requires a new tap. An uncertain send never triggers an automatic retry.

The [offline checks](../docs/input-fixture.md#phase-2m--fixture-only-compose-dialog) exercise the controller and compile the Compose tests. No phone test or new host mode. The normal daemon, launch picker, scratch agents and Git workflows cannot use this dialog.

## Phase 2N · Offline detail stream

[DetailStreamTest](app/src/test/java/dev/relay/app/DetailStreamTest.kt) drives the app's foreground state, OkHttp WebSocket listener and REST replay together. The fixture must fill gaps through the highest observed sequence before another question can appear, even when a reconnect returns an older snapshot. The [test procedure](../docs/input-fixture.md#phase-2n--offline-detail-stream) needs no listener, device or Pi installation.

## Phase 2O · Scripted Pi through the detail stream

The [opt-in JVM test](../docs/input-fixture.md#phase-2o--scripted-pi-through-the-detail-stream) connects `RelayState` to injected Fastify WebSocket frames and authenticated REST over test pipes. It checks fresh questions after backgrounding, an approval, a lost denial reply without a second send, and Stop on a third turn. The fixture alone launches and starts follow-ups. No Relay listener, TLS or device test; only the scripted provider listens on ephemeral loopback.

## Phase 2P · Publication through the detail stream

Two [offline JVM checks](../docs/publication-demo.md#phase-2p--publication-through-the-detail-stream) run the app's launch, detail and publication state against the 2G mock. A simulated second client starts a follow-up that revokes an open preview. Status reads reconcile lost receipts; a late receipt cannot replace a newer review. Only `RELAY_PUBLICATION_E2E_NODE` is required. These tests use disposable local Git, not scripted Pi, a phone or an external remote.

## Phase 2Q · Rejected push recovery

After **Commit & push** returns `local_only`, check the local tip and destination status. The commit is retained. Review **Push existing to local fixture**, verify the outgoing commit and destination, and confirm separately. Reconnecting never submits it. The [offline tests](../docs/publication-demo.md#phase-2q--rejected-push-recovery) cover normal and lost replies, and verify that both repositories end at the original commit without another commit.

## Planned QR code pairing

**Not implemented yet.** The goal is to pair once without typing a long token, then reconnect silently using Android Keystore.

1. The owner requests a QR code in a private workstation terminal. Generate it locally with the Relay origin and a short-lived, single-use pairing code, **not** the long-lived bearer token.
2. In Settings, choose **Scan pairing code**. Scan on-device without Google services, validate the origin against the existing transport policy and show the host for confirmation before contacting it. Never send an existing credential to a scanned host.
3. The host redeems the code once and issues a revocable credential. Verify authenticated health before replacing the saved connection. Reject expired, cancelled or reused codes, including simultaneous redemption attempts. Keep codes and tokens out of URLs and logs.

Keep manual entry available if camera access is denied or the workstation is remote. See [token recovery over SSH](../docs/runbook.md#token-recovery-over-ssh).

## Client behavior and limits

- `RelayApi.kt` builds all routes under `/api/v1`. The scratch launch body stays unchanged (`executionProfileId: "scratch"`, no environment). Launch, follow-up and review use independent UUID `Idempotency-Key` values, reused for unchanged retries. Edits can start another run. No automatic command resubmission. Cancel sends an empty POST with **`X-Relay-Run-Id: <confirmed run UUID>`**, no idempotency key. The server must atomically reject a stale run ID; the local check alone cannot close the race.
- The list refreshes in the foreground every 15 seconds and shows the last in-memory snapshot when disconnected. Counts cover the first 50 agents only. Forms and pending keys survive rotation, not process death. Follow-up drafts and retries are scoped to the open detail. Check host history before reissuing a request of uncertain outcome after leaving or restarting.
- Detail fetches the agent snapshot, replays `/agents/{id}/events?after=N` as needed and opens `/events?agentId=…&after=N` over WSS (WS for the debug tunnel) without a subscription message. Only contiguous applied sequences advance the cursor, not `latestSeq`. Duplicates are ignored; gaps, overflow and disconnects trigger resync with backoff and jitter. Foreground return reconnects; reopening detail starts at zero. Authentication failures require manual retry or new credentials.
- No on-disk event cache. The timeline retains 250 entries, limits displayed text per entry to 32,768 characters, and replaces streamed deltas with completed text. REST responses are limited to 4 MiB; WS text frames over 512 Ki characters are rejected after receipt. Requires replayable history from sequence 1; no pruned-history reset protocol in this phase.

## Checks

Default JVM fixtures intercept requests without network I/O and cover origin/auth policy, v1 routes and bodies, UUID retries, cancel headers, prompt limits, safe errors, event ordering, delta replacement, run gating, demo selection, paginated review, stale changes and receipts, dashboard navigation, paging and metrics. Compose device tests use deterministic data for the four tabs, launch validation, stop confirmation, settlement and the confirmed review flow. `./gradlew --offline :app:assembleDebugAndroidTest` builds the test APK without running it. Device tests also check Android's cleartext policy. For the opt-in socket binding test run `./gradlew -PrelayTailnetIp="$ip" -Pandroid.testInstrumentationRunnerArguments.relayCheckVpn=true :app:connectedDebugAndroidTest` with the phone unlocked and Tailscale connected; it creates a VPN socket without contacting a host. `PreviewAgents` uses fixture data only.

For a device smoke test, use a **mock** host first: verify bad credentials fail, launch two scratch sessions, rotate and background the phone during output, then reopen and check for missing or duplicated text. Confirm follow-up reaches only the selected settled session. Dismiss Stop once, then confirm it; verify the server rejects stale run IDs and the UI reflects the actual outcome. Check token persistence after app restart and clearing via Settings. A real Pi smoke test is separate and requires operator approval.
