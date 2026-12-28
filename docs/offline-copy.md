# Phase 2J — stopped-state recovery drill

**Synthetic test only. This is not a production backup or encryption tool.** Exercise the [manual rollback procedure](runbook.md#recovery-and-rollback) on the [2G publication mock](publication-demo.md), not a service directory, real project or live database. No CLI, listener, credentials from disk, inference, container or push. With Linux, Node 24.18.x, `/usr/bin/git` and the existing server dependencies, from the repository root:

```sh
(cd server && npm run check && node --test test/offline-copy.test.ts)
```

## What to check

1. The [tests](../server/test/offline-copy.test.ts) create a private disposable `publication-fixture/` using the existing mock verifier in memory. Fastify injection launches two successive turns on one agent and confirms two `commit_only` previews. Check local status, save both cursors and await server close (including the worker and SQLite). No requests or writers may survive the stop.
2. Record the known-good stopped tree's SHA-256 digest **separately** (test memory). Copy the entire fixture to another private temporary root, not just the working files or latest checkpoint. This includes `relay.sqlite` with run/event history and idempotency keys, `fixture.json`, the incoming bundle, registry, seed and both bare repositories, working files, publication ledger with receipts and all recovery points. No bearer, verifier file, personal keys or Pi sessions are required or tested.
3. After verifying the copy, the test removes **only its own synthetic source root** to simulate loss. Verify the backup without the original, restore to a third, empty root, then start the same mock on the verified **restore**, never the backup. Retry the exact *first* confirmation and key: the original receipt returns without moving the newer tip. A changed request conflicts. The launch key, status, history page, next older run and ordered event suffix after the first settlement all survive.
4. Close again and [reconcile](recovery.md) the restored registry. Restore the first run's checkpoint to a comparison directory: one visit there, two in the current workspace. The backup's files, modes, inodes and modification times remain unchanged. The test harness retires its temporary roots; there is nothing to install or roll back.

## Copy contract and refusals

[offline-copy.ts](../server/src/offline-copy.ts) accepts only canonical, owned `0700` test roots from `temporary()` under the local temporary directory. Source and restore contain only `publication-fixture/`; backup also has a private `manifest.json`. All calls require an explicit `quiescent: true`. This **asserts**, not establishes, exclusive offline access. Use only trusted, settled 2G fixtures with confirmed decisions and the mock's `077` umask. The scope checks include the pinned seed, fixture identity, required files and consecutive checkpoint hashes. They do not establish application consistency or repair prior corruption. Check status before stopping; never bless an unknown tree by taking a new digest.

- `stoppedDigest` inventories directories (including empty ones) and regular files in path order, binding relative names, exact modes, lengths and SHA-256 content digests. Pass this trusted digest to `backupFixture`, `verifyBackup` and `restoreFixture`. The library regenerates the versioned manifest from disk, checks its exact bytes and compares the digest with the separate reference. It never takes a path from a manifest. Replacing both payload and manifest cannot replace that reference.
- Refuse links, special files, foreign ownership, device changes within a tree, unsafe names or modes, writer/pending/lock entries and unexpected root files. A clean shutdown here leaves **no SQLite sidecars**. A WAL, SHM or journal means stop and preserve **everything** for inspection, not permission to remove or skip it. Limits: 1,024 entries including the root, 12 levels, 512 relative ASCII characters, 128 per component, 4 MiB per file and 16 MiB total payload. Only `0700` directories and `0600`/`0400` files. This is deliberately narrower than general service state.
- Require disjoint roots and an empty destination. Create the state directory and files exclusively, flush and re-read the complete result. No overwrite, merge, unlock, repair or deletion. Only successful return accepts a copy. On error keep any partial tree aside; don't start it or reuse its directory. Tests cover refusals, changed modes and bytes, missing or extra entries, a forged manifest, a self-consistent replacement and a simulated silent write fault.

## Remaining risks

Copies and manifests are **plaintext**. SHA-256 is neither encryption nor authentication without a trusted reference. The backup is write-once by library policy, not immutable storage. The drill uses independent directories on one host, not independent media. It trusts the host, caller and local filesystem; no defense against concurrent mutation, hostile mounts, rollback of the trusted reference, disk failure or power loss. No preservation of ACLs, xattrs, SELinux labels or timestamps.

Before valuable data, require an **external encrypted destination**, independent key custody and tested key recovery, a protected out-of-band integrity record, retention and capacity planning, and a separate restore exercise under the intended identity. Preserve newer state, check ownership, permissions and labels, and handle restored credentials separately per the [runbook](runbook.md#recovery-and-rollback). Neither a backup nor a historical receipt authorizes replay or publication.
