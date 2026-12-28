# Run history and host metrics (Phase 2I)

[API](api.md) · [Response schemas](../shared/protocol/dashboard.schema.json) · [Security boundary](security.md)

Use the `history` and `host_metrics` capabilities in authenticated `/api/v1/health`. Both reads use the same bearer, rate limit and `Cache-Control: no-store` as agent detail. They add no database migration, worker, project access, permission, action or background sampler. Unknown or repeated query fields are invalid. Keep credentials, search text and prompt content out of URLs and logs.

## `GET /api/v1/history`

`runs` contains **terminal runs**, not one entry per agent. `id` is the run UUID. Use `agentId` to open the shared conversation, which can include newer runs. `projectId` and `modelId` are the agent's fixed scope. `createdAt` is enqueue time, `startedAt` is entry to `starting` (null if never started), and `endedAt` is settlement, including interruption recorded during reconciliation. All timestamps are UTC ISO 8601. These times don't prove provider acceptance or successful execution.

The title comes from the first recorded user message **for that run**, including follow-ups. It uses the first line after trimming, collapses whitespace, controls, format characters and lone surrogates to spaces, and keeps at most 80 Unicode code points. Missing or unusable text becomes `Untitled run`. No prompt field, message body, output, failure detail, review data or event payload is returned. **Treat titles as sensitive**: like `/agents`, a title can include an entire short, one-line instruction. Clipping is not secret detection. Search loaded titles on the client; there is no `q` parameter.

- `state`: exactly `succeeded`, `failed`, `cancelled` or `interrupted`. `projectId`: `^[a-z][a-z0-9-]{0,47}$`. Either or both are optional exact filters; a valid unknown project matches nothing.
- `limit`: 1–50, default 25. `before`: exclusive positive decimal SQLite rowid, at most `9223372036854775807`. Neither number accepts signs, leading zeros or fractions. Omit `before` initially. Keep the same filters and pass `nextBefore` unchanged as a string; null means no more matches at that read.
- Order is descending **run insertion order**, not completion time. This works across equal timestamps and avoids offset drift when new runs arrive. It isn't a frozen snapshot: a run settling after its position was passed needs a refresh from the top. Reset pagination on filter/host changes or database replacement or rebuild. Cursors are not run IDs. A page bounds results, not all SQLite work: sparse filters and long per-agent journals can require scanning older rows.

## `GET /api/v1/host`

No parameters. `sampledAt` is UTC at the end of a request-time sample, not a synchronized instant across sources. `adapter` is the configured backend. `piVersion` is the startup pin `1.9.0` for `pi` (including scripted Pi), otherwise null. This doesn't invoke Pi or establish worker liveness, model availability, login or network health.

`active` counts unsettled `starting`, `running` and `cancel_requested` runs; `queued` counts unsettled `queued` runs in the same SQLite query. `capacity` is configured concurrency. These describe the Relay scheduler, not an OS process inventory.

| Reading | Linux source and interpretation |
| --- | --- |
| `cpuPercent` | Two aggregate `cpu` lines from `/proc/stat` about 100 ms apart within the request. Sum deltas of user, nice, system, idle, iowait, irq, softirq and steal. Report `100 × (total − idle − iowait) / total`, rounded to one decimal. This includes steal as non-idle and doesn't double-count guest fields. A regressing counter or no elapsed ticks gives null. |
| `memory` | `/proc/meminfo` `MemTotal` and `MemAvailable` in kernel kB × 1024. Available is the kernel estimate, **not** `MemFree`. |
| `disk` | Node `statfs(config.root, { bigint: true })` for the filesystem containing Relay state. Total is `blocks × bsize`; available is `bavail × bsize` for an unprivileged user. Excludes reserved space from available. Not a directory size, quota or guarantee that a write will succeed. |

Only the first 256 bytes of each proc file are read. Each metric is independently nullable: unsupported platform, unavailable or malformed source, impossible byte counts or unsafe integer conversion means unknown, never a guessed zero. Valid sizes have `0 ≤ availableBytes ≤ totalBytes` and positive total. They reflect the daemon's view of aggregate resources, not per-agent usage or cgroup limits. Even the mock reports these real readings when available. No GPU, names, paths, device details, process arguments, environment, raw errors or command execution.

## Local check

```sh
cd server && npm run check && node --test test/dashboard.test.ts
```

Tests use disposable SQLite fixtures and Fastify injection only. They check schema and auth, paging and follow-ups, worker counts, deterministic counters and independent failures, and the authenticated platform response shape. No listener or Pi execution. The routes store no samples or new state; removing them and their capabilities requires no data conversion.
