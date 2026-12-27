# Relay v1

[OpenAPI](../shared/protocol/openapi.yaml) · [event schema](../shared/protocol/event.schema.json)

All routes under `/api/v1`, including the WebSocket upgrade, require `Authorization: Bearer <Relay token>` over HTTPS/WSS outside loopback, except for the [opt-in HTTP/WS debug tunnel](runbook.md#temporary-http-over-tailscale). The daemon is not a general Pi RPC tunnel. No credentials in URLs. Errors are `{code,message}`. Health reports the selected adapter, not provider login status. Project and model lists are host allowlists. The `pi-fixture` host setting uses the real `pi` adapter with only `relay-fixture/stations` (scripted local responses). That provider prefix is reserved and rejected in live mode.

## Commands

- `POST /agents` with `{"projectId":"scratch","modelId":"mock/fixture","executionProfileId":"scratch","prompt":"Read the station list"}` for the mock. Use actual `/models` IDs for Pi. No extra body properties.
- `POST /agents/{id}/messages` with `{"prompt":"Which is last?"}` starts a new run on that session only after success, failure or cancellation. No in-flight steering or automatic resumption. A failed or cancelled run may not have saved any Pi context.
- Both require a fresh `Idempotency-Key` UUID per intention. Retry the *same* request with the same key after an ambiguous response. Same key and payload (including target, ignoring field order) returns the current agent snapshot; mismatched reuse is `409 key_conflict`. `202` means queued or previously accepted, not success. User messages in history record accepted Relay requests, not proof the provider processed them.
- `POST /agents/{id}/cancel` with **no body**; send `X-Relay-Run-Id` from the confirmation UI to guard against cancelling a newer run (`409 stale_run`). Without it the current run is targeted. Repeat is harmless for the same run. Stop is not rollback. Normal cancellation may lose a race to success.

## Reading

1. List `/agents?limit=50&offset=0`; obtain `/agents/{id}` for the current run and latest sequence. IDs are opaque. The host keeps one timeline per agent across runs. Timestamps are UTC.
2. Use `/agents/{id}/events?after=0` for up to 50 events. `latestSeq` is a high-water mark, **not** a cursor. Advance only through applied, contiguous events, starting at 1. Ignore duplicates. Request the next page after the last applied event. `409 reset` means cursor ahead of host; discard local view and reopen from zero. No history pruning in this build.
3. Upgrade `/events?agentId={id}&after={lastApplied}` with the same header. One JSON text frame per event. No subscribe frame. The server reads committed rows from the cursor before and during live delivery; the REST-to-WS handoff has no gap. Ping/pong every 20s; no client data frames. Disconnect, gap or overflow: back off with jitter, refetch and reconnect. No delivery promise while backgrounded.
4. `state.changed` drives status. Append `message.delta` to a transient assistant buffer. `message.completed` **replaces** that partial with authoritative public text, never append both. `tool.started` / `tool.finished` carry only a name, correlation ID and outcome, not inputs or results. `error` has safe text. `run.settled` ends that run exactly once. An interrupted run requires manual inspection and a new launch.

Limits: 64 KiB body, 1–8000 nonblank prompt characters, 240 requests/min shared across the one host, eight streams, one in-flight event per socket. No push, `/host`, approval, resume, Git or review routes yet.

The [Phase 2 design](adr/0002-sandbox-recovery-and-git.md) describes future review and Git actions, **not** a change to v1. Preserve the current scratch contract. New actions will require server-enforced capabilities, explicit authorization, stale-revision checks and durable idempotency; never accept raw Git commands, filesystem paths or remote URLs from Android.
