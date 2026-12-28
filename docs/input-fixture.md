# Phase 2K — one synthetic Pi confirmation

**Test only.** Can Relay wait for an explicit decision, deliver it to the right Pi process and survive disconnects without sending it twice? The only question is **Show the synthetic station name?** The possible tool results are the literal `Summit` and `Withheld`. No files are read by the tool. This is not a permission system, approval for other tools or an Android dialog.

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

The next client check should use the same test injection, render only known actions, and disable decisions on replay gaps, disconnect, expiry, changed run or settlement. Keep installation, notifications and support for any real operation separate.
