# Phase 2G — Android review to disposable local Git

**Synthetic edits, real checkpoints, real Git.** This is a separate mock, not the service. The only push target is a second, independently initialized **local bare repository** in a private test directory. No checkout import, user-specified path, model, Pi session, container, project test, GitHub, external transport or Git credential. Neither `scratch` nor [2E mock receipts](review-demo.md) can publish.

## Reproduce without a listener or device

With [server dependencies](../README.md#local-quickstart), Linux, Node 24.18+ (24.x), `/usr/bin/git` and the [Android prerequisites](../android/README.md#build), from the repository root:

```bash
(cd server && npm run check && node --test test/publication*.test.ts)
(cd android && RELAY_PUBLICATION_E2E_NODE="$(command -v node)" \
  ./gradlew --offline :app:testDebugUnitTest --tests dev.relay.app.PublicationIntegrationTest.clientToLocalGitAndBack --rerun)
```

The [JVM check](../android/app/src/test/java/dev/relay/app/PublicationIntegrationTest.kt) sends real `RelayApi` requests from an OkHttp interceptor over pipes to [Fastify injection](../server/test/publication-bridge.ts). The test generates a one-use test host with a random bearer, then closes it and removes its own temporary root. It exercises discovery, launch, timeline replay, verified status, preview, local commit, stale push after a follow-up, review of an earlier outgoing commit plus new changes, confirmed local delivery and matching-key receipt replay. `--rerun` prevents cached results hiding a skipped opt-in. Check the XML for **one executed, zero skipped**. This does not test TLS, sockets, device UI or the live service. A [separate 2H check](coding-publication.md) opts into the installed CLI, a scripted loopback provider and a simulation of container tools.

The [API tests](../server/test/publication-api.test.ts) also cover auth, cancellation, isolation, concurrent requests, exact JSON shapes, restart, key reservation without a receipt, changed files, interrupted writers, offline restore and a real `receive-pack` rejection followed by reviewed delivery of the **same** commit. [2F tests and failure rules](publication.md) still apply, including transport uncertainty and process loss after the local ref advanced. No external Git transport in either suite.

## Phase 2P — publication through the detail stream

Run the [publication stream tests](../android/app/src/test/java/dev/relay/app/PublicationStreamIntegrationTest.kt) from the repository root with the same prerequisites as 2G:

```bash
(cd android && RELAY_PUBLICATION_E2E_NODE="$(command -v node)" \
  ./gradlew --offline :app:testDebugUnitTest --tests dev.relay.app.PublicationStreamIntegrationTest --rerun)
```

Check `android/app/build/test-results/testDebugUnitTest/TEST-dev.relay.app.PublicationStreamIntegrationTest.xml` for **four executed, zero skipped** (two 2P scenarios below and two [2Q rejection scenarios](#phase-2q--rejected-push-recovery)). Each test runs `RelayState` from catalog and launch through settled detail and local Git review. Only the [injected WebSocket transport](../server/test/fixture-streams.ts) and [HTTP pipe](../android/app/src/test/java/dev/relay/app/FixtureBridge.kt) are shared with 2O. Each host is a fresh `publication_fixture` mock with its own credential, registry and local bare destination. No Pi or station decisions.

- Background and reopen a commit preview. An old tap cannot confirm even an identical new preview. Lose the successful commit reply; a status GET recovers the receipt and local tip. While a **Push existing** preview is open, simulate a second client by sending a follow-up directly through the test harness. Its streamed settlement must leave the old review stale, even after reconnect. Explicitly refresh, inspect the first outgoing commit and the new changes, then confirm **Commit & push**. Drop that reply while backgrounded. Foreground return checks status, matching the receipt revision and destination, and verifies equal local and destination tips. Only the two intended confirmations were sent, with distinct keys.
- Hold a successful commit response until another turn settles. The old receipt must not restore the previous review. A fresh status and preview show the retained commit in outgoing history, without another confirmation or a push.

These tests use real Git on disposable data and real Fastify-injected frames, not a network connection or Compose device interaction. The bridge removes its own temporary root after shutdown. No service, schema, installation or rollback changes.

## Phase 2Q — rejected push recovery

Run the four JVM checks above. To exercise the shared rejection fixture separately without Android:

```sh
(cd server && node --test --test-name-pattern='real local rejection' test/publication-api.test.ts)
```

The [test helper](../server/test/publication-rejection.ts) creates an exclusive lock for the new `relay/<agent UUID>` ref **only in the disposable destination**, after the initial preview. Git's real `receive-pack` receives the commit object but cannot update the ref. The test verifies that distinction and removes only its own lock. Do not remove locks from an actual repository. This fault is available only in the standalone mock's test harness, not via the service, app or HTTP requests.

1. Confirm **Commit & push**. The receipt and fresh status say `local_only`; the local tip advanced once, the destination branch is absent and no changes remain to commit. There is no automatic retry.
2. Preview **Push existing**, background and reconnect. The old confirmation is unusable even for an identical revision. Review the sole outgoing commit, parent, message, changes, checkpoint and destination again. A new explicit confirmation uses a different key and does not create another commit.
3. Check fresh `pushed` status. The harness independently reads both Git repositories: both agent refs equal the retained tip, its parent is the seed and both `main` refs are unchanged. Repeat with both successful HTTP replies discarded. Exactly two confirmations are sent in each scenario.

The bridge removes the test root on exit. No Pi, real project, external Git transport, device or service change.

## Optional operator walkthrough

For a local walkthrough only, use a fresh disposable private directory and an unused loopback port 8080. Do not substitute a live state directory, token, project, service, remote or phone. Do not expose the listener. In a private terminal, with tracing off:

```bash
cd server
umask 077
export RELAY_ADAPTER=mock
RELAY_STATE_DIR=$(mktemp -d) || exit 1
export RELAY_STATE_DIR             # keep track of this directory
node src/token.ts                 # first setup only; displays the test pairing token once
npm run publication-demo          # 127.0.0.1:8080
```

In a second private terminal set up only the [runbook's `relay` helper and `base`](runbook.md#local-exercise). Confirm authenticated health reports `mock` and `publication_fixture`, **not** `review_fixture`. Use synthetic prompts and commit messages only. There is no option to choose another branch or destination.

```bash
relay "$base/health" | jq .
relay "$base/projects" | jq .
body='{"projectId":"publication-demo","executionProfileId":"fixture-edit","environmentId":"local-git","modelId":"mock/fixture","prompt":"Example greeting"}'
launch_key=$(uuidgen)
id=$(relay -H "Idempotency-Key: $launch_key" --json "$body" "$base/agents" | jq -er .id)
relay "$base/agents/$id" | jq .     # wait for succeeded
url="$base/agents/$id/publication"
status=$(relay "$url")
jq . <<<"$status"
proposal=$(jq -c '{runId,action:"commit_only",message:"Update the example greeting"}' <<<"$status")
view=$(relay --json "$proposal" "$url/preview")
jq . <<<"$view"                     # stop and review; no commit yet
```

Check the full branch, base, tip, checkpoint, `not_run`, message and every change. Only if you explicitly choose to **commit in this disposable repo**:

```bash
confirmation=$(jq -ce '{runId,action,message,revision}' <<<"$view")
key=$(uuidgen)
relay -H "Idempotency-Key: $key" --json "$confirmation" "$url/confirm" | jq .
relay "$url" | jq .                # local_only, retained commit ID, no remote branch
unset token
```

For an independently authorized Android walkthrough, select **Greetings · local Git demo** and **Review local Git**. Inspect the changed greeting, added visits and deleted old file. **Commit only** creates one commit. Send a separate follow-up to make more changes, or preview **Push existing to local fixture** to send an existing local commit without duplicating it. A **Commit & push to local fixture** preview shows every prior outgoing commit, including its message and changes, plus the proposed commit. Verify the destination UUID, branch and expected tip. Every action needs an explicit preview and confirmation. **Keep working** only records that choice. The UI requires the latest settled run and rechecks status on reconnect. See the [wire contract](api.md#local-git-publication-fixture).

## Authority, failure and rollback

- Only the explicit mock entry point initializes `publication-fixture/` below the private test root. SQLite owns run state, scope and key reservations. A dedicated worker thread serializes the synchronous registry, outside the HTTP event loop; it is **not a sandbox**. The host pins an exact SHA-256 greeting seed, imports the synthetic bundle into two independent bare repositories, and checks the saved fixture identity. Never repair or adopt an existing registry as a new demo.
- The publication project's prompt is history only. Each turn applies one fixed trusted batch under the writer lease; no prompt or command is sent to the registry. The final checkpoint includes the run UUID. A stop can race a batch, not roll it back. A cancelled or interrupted run cannot publish. The `fixture-edit` batch is not the 2D `project-write` profile and cannot claim passing tests. The latter's test requirement is unchanged.
- The [publisher](publication.md) revalidates the final snapshot, working files, branch, ledger, policy, outgoing history and intended destination under the same writer exclusion. The normal event stream contains no diffs, proposed messages or receipts. At most eight registry requests may be pending, one per agent; identical in-flight calls can share a result. Only the last issued preview per agent is eligible for a new confirmation. Restart or eviction (64 preview slots) requires another preview.
- A response is **not** a delivery guarantee. Check fresh status after every action or ambiguous response. A `local_only` push result retains the local commit: inspect the current refs, then use a **new** `push_existing` preview, confirmation and key if appropriate. Do not resubmit a commit. A `pushed` status concerns only the displayed local tip, not any uncommitted changes. `remote_unknown` blocks pushing. Inspect the fixture before deciding again. A stale preview, missing receipt or changed run never triggers an automatic action.
- On `inspection_required`, unexplained interruption or damaged state, stop and preserve the entire root. Confirm workers and Git processes have stopped. Never steal `writer/`, promote pending bytes, rewrite refs, delete surviving work or replay a command. Use [offline comparison restore](recovery.md) on the private `publication-fixture/registry/` only. Limits remain 32 recovery points, 64 ledger entries per workspace and 32 outgoing commits. No aggregate quota, independent backup or production secret/CI policy.
- Stop the foreground mock with Ctrl+C. To check restart use the same private test root and invocation; never regenerate a token as part of restart. To retire it, set aside only that disposable root and unset `RELAY_STATE_DIR` and `RELAY_ADAPTER`. No service, networking, phone or Podman changes required. Normal `npm start` remains scratch-only; do not point it at the fixture database.
