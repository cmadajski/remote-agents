# Phase 2E — synthetic review

**A review receipt is not a commit, a push or permission to do either.** This is a separate mock walkthrough of the Android and API flow in [ADR 0002](adr/0002-sandbox-recovery-and-git.md). It does not load a checkout, a [2D](coding-tools.md) workspace, Pi, Podman or a provider. There is no publishing code. Normal `npm start`, Pi and the service units still offer only `scratch`.

## Offline checks

With the installed dependencies, from the repository root:

```sh
(cd server && npm run check && node --test test/review*.test.ts)
(cd android && ./gradlew --offline :app:testDebugUnitTest :app:assembleDebug \
  :app:compileDebugAndroidTestKotlin :app:lintDebug)
```

See the [Android prerequisites](../android/README.md#build). Node uses in-process HTTP injection and disposable databases, including a v1 upgrade. The JVM uses OkHttp interceptors, not a test listener. These commands **compile** the Compose device test, not run it. A phone test or network setup requires separate approval.

## Optional local mock walkthrough

Use only synthetic prompts and proposed messages. For an operator-initiated test, make a fresh private state directory. Don't reuse a live token, smoke unit or project. Do not start a second listener on an occupied port.

```bash
cd server
umask 077
export RELAY_ADAPTER=mock
RELAY_STATE_DIR=$(mktemp -d) || exit 1
export RELAY_STATE_DIR               # keep track of this private test directory
node src/token.ts                   # first setup only; displays the test token once
npm run review-demo                 # 127.0.0.1:8080, not a deployment
```

In a second private terminal, use the [runbook's `relay` helper](runbook.md#local-exercise) to supply the bearer header, **not** a URL or command-line token. Confirm `/health` reports `mock` and `review_fixture` before proceeding.

```bash
relay "$base/health" | jq .
relay "$base/projects" | jq .
body='{"projectId":"review-demo","executionProfileId":"demo-write","environmentId":"python-demo","modelId":"mock/fixture","prompt":"Review example greetings"}'
key=$(uuidgen)
id=$(relay -H "Idempotency-Key: $key" --json "$body" "$base/agents" | jq -er .id)
# Wait for this run to succeed, then inspect BOTH pages.
relay "$base/agents/$id" | jq .
page=$(relay "$base/agents/$id/changes")
jq . <<<"$page"
next=$(jq -er .nextOffset <<<"$page")
rev=$(jq -er .revision <<<"$page")
relay "$base/agents/$id/changes?offset=$next&revision=$rev" | jq .
# Optional explicit decision; records only a synthetic receipt.
decision=$(jq -c '{runId,revision,decision:"approve",commitMessage:"Use friend for blank names"}' <<<"$page")
review_key=$(uuidgen)
relay -H "Idempotency-Key: $review_key" --json "$decision" "$base/agents/$id/review" | jq .
unset token
```

In an authorized Android test use **New agent → Greetings · review demo**, choose an environment, profile and the mock model, enter a test prompt, then **Launch agent**. Once settled, open **Review changes**. The prompt is recorded in history but never interpreted. A short simulated turn shares Relay's queue, stop and replay semantics; it never goes through the RPC worker. The environment and profile choose the example, not an image or runtime permission.

| Environment | Profile | Expected review |
| --- | --- | --- |
| Python | Demo write | Five changes on two pages, including a deletion and a new executable. Simulated tests passed, checkpoint verified. Load both pages and edit the message to try approval. |
| Assets | Demo write | Binary and truncated changes, excluded paths with reasons, failed simulated tests and incomplete checkpoint. Approval blocked. |
| Either | Demo read | No changes, no tests or checkpoint. Approval blocked. |

Try Back, rotate, disconnect and reconnect. The client rechecks the run, revision and receipt before enabling decisions. Recording **Reject**, **Request changes** or **Keep working** retains the example and, like **Approve**, does not send a prompt. Return to detail for an explicit follow-up. A new successful turn has its own review even if the files look identical. Try submitting the old revision with a *new* key: expect `409 stale_review`. An exact retry with the original key returns only the original receipt. See the [API](api.md#synthetic-review).

## What the proof covers

- `server/src/review.ts` compares two in-memory file maps. No paths from the phone, symlink traversal, Git attributes, external diff drivers, hooks or model-generated suggestions. The branch and `simulated:` digests illustrate identity, **not actual Git refs**. The fixture test/checkpoint indicators do not imply work was executed or backed up.
- At most 50 changed files, 16 exclusions, 64 KiB per source file, 512 KiB across both trees. Plain-text previews have three context lines, 8 KiB per file, three files per page. The differing span is limited to 4,096 lines per file and 2,097,152 comparison cells across files. Oversize inputs fail closed. Work-budget overflow marks the file truncated, with conservative replacement counts. Invalid UTF-8 and unsafe controls suppress the diff. Excluded contents are not in the response. Filename rules are **not secret scanning**.
- The revision covers full file bytes and modes on both sides (including unseen bytes), displayed metadata and diffs, simulation scope, run, workspace identity, base, branch, tip, null destination, tests, checkpoint and exclusions. New decisions synchronously recompute it on the single exclusively owned host. A real workspace would require a writer lease, quiescence, a verified immutable snapshot and fresh ref checks; this fixture does not provide those.
- SQLite stores one decision per agent/revision and its retry key atomically, outside the event stream. Only the latest successful current run is reviewable. No history browser, approval grants, discard, remote or automatic actions. **Do not reinterpret a demo receipt as Phase 2F authorization.**

## Stop and rollback

Stop the foreground mock with Ctrl+C. The test verifier lives at the test root; database and simulated history are in `review-fixture/` below it. Restart only with the same private root and `npm run review-demo` to check persistence. To retire it, set aside only that disposable root, then unset `RELAY_STATE_DIR` and `RELAY_ADAPTER`. No service, network or Podman cleanup is needed. Before any separate upgrade of existing state, see [schema migration and rollback](runbook.md#recovery-and-rollback).
