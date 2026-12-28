# Relay

Private, single-user Android client and Fedora supervisor for Pi agents. **Scratch milestone, not for real repositories.** Agents live on the host; closing the phone doesn't cancel them. The daemon defaults to a deterministic mock and only listens on `127.0.0.1:8080`.

**Phase 2Q:** [Rejected push recovery](docs/publication-demo.md#phase-2q--rejected-push-recovery) verifies that Android retains a local commit after a real Git rejection. Only a freshly reviewed **Push existing** action delivers the same tip, even with lost replies. Disposable local repositories only.

**Phase 2P:** [Android publication checks](docs/publication-demo.md#phase-2p--publication-through-the-detail-stream) use live event replay and disposable local Git. A new turn invalidates a push preview. Lost confirmation replies trigger status reads, not duplicate commits or pushes. No external destination, Pi or device needed.

**Phases 2K–2O:** a [fixture-only Compose dialog](docs/input-fixture.md#phase-2m--fixture-only-compose-dialog) asks before showing a synthetic station name to scripted Pi. The [offline integration](docs/input-fixture.md#phase-2o--scripted-pi-through-the-detail-stream) connects Android detail state to Fastify-injected WebSockets and real Pi RPC. It checks approval, a lost denial reply without resending, and cancellation. No live approvals, new daemon option or device test.

**Phase 2J:** the [offline recovery drill](docs/offline-copy.md) verifies a stopped synthetic fixture copy by restoring the registry, commits, checkpoints, receipts and SQLite history after losing the original. Not a production backup tool.

**Phase 2I:** native **Projects**, **History** and **Host** tabs now accompany Agents. Browse the supported catalog, filter terminal runs and inspect sourced [host metrics](docs/dashboard.md). A separate [Phase 2H integration](docs/coding-publication.md) checks five scripted Pi turns through the Kotlin client, blocking commits and pushes when simulated tests fail or are missing. No new live profile.

**Phase 2G:** the [local Git demo](docs/publication-demo.md) connects Android review to verified synthetic workspaces and the [trusted Git publisher](docs/publication.md). Preview and explicitly confirm a commit or push to a disposable **local bare repository**. A JVM test exercises the Kotlin client through Fastify and real Git without a listener or phone. Separate `npm run publication-demo` mock only; no real projects, GitHub or deployment.

The [Phase 2E synthetic review walkthrough](docs/review-demo.md) pairs a separate `npm run review-demo` mock with native Android project, environment and profile selection, paginated diffs, simulated test and checkpoint status, an editable proposal and revision-bound decisions. Those receipts cannot publish anything. `npm start` and Pi still offer only `scratch`. Back up existing state before [SQLite schema upgrades](docs/runbook.md#recovery-and-rollback).

The separate [scoped coding proof](docs/coding-tools.md) passed scripted Pi RPC tests in real rootless Podman on [synthetic Git workspaces](docs/project-workspaces.md) with [verified recovery points](docs/recovery.md). This was a developer-account test, not a service deployment or the container path used in 2H. See the [session handoff](PHASE-2-HANDOFF.md) and [workspace, recovery and Git design](docs/adr/0002-sandbox-recovery-and-git.md) for the remaining integration and deployment boundaries.

## Local quickstart

Linux, Node **24.18+ (24.x)** and `/usr/bin/git`. No Android tooling, provider credentials, Pi installation or Tailscale required for the default tests. `npm test` includes real Git pushes between temporary local fixtures, never from this checkout or to an external remote.

```sh
cd server
npm ci --ignore-scripts
npm run check
npm test
# Optional: Pi 1.9.0 against a temporary loopback model, never a live provider
RELAY_TEST_PI="$(command -v pi)" npm run test:pi
```

To try the mock API in a private terminal:

```sh
cd server  # from the repository root
export RELAY_ADAPTER=mock RELAY_STATE_DIR="$PWD/.relay"
node src/token.ts  # first setup only; displays a new bearer token once
npm start
```

Use the [local walkthrough](docs/runbook.md) to launch and replay a task. Stop with Ctrl+C. Rerunning the token command rotates access on the next start. Keep `.relay/` private and outside any shared checkout.

## What's here

- [Server](server/): authenticated project/model catalog, idempotent launch and follow-up, two workers plus bounded queue, cancellation, SQLite history, ordered WebSocket replay and interruption recovery.
- [Android](android/README.md): HTTPS by default, Keystore-protected token, dark Compose list, launch, agent detail and synthetic review. Requires JDK 17 and SDK 36. For a personal debug build without certificates, see [HTTP over Tailscale](docs/runbook.md#temporary-http-over-tailscale). On API 37 the operator confirmed real Pi with a scripted model: launch, tool output, background/reconnect, follow-up, parallel sessions and independent stops.
- [Protocol](docs/api.md) · [Pi decision](docs/adr/0001-agent-backend.md) · [Security boundary](docs/security.md) · [Operator runbook](docs/runbook.md).

**Planned: [QR code pairing](android/README.md#planned-qr-code-pairing).** Scan a one-time code on the workstation instead of typing a bearer token. Until then, use manual setup or [rotate a lost token over SSH](docs/runbook.md#token-recovery-over-ssh).

[Stage and check a pinned Fedora release](docs/runbook.md#stage-a-release-without-installing-it) with `deploy/stage.sh`. A [temporary Pixel test](docs/runbook.md#temporary-pixel-test-with-the-real-pi-cli) can use real Pi with a **scripted local model** and the existing mock pairing. It requires operator approval, not a provider account. The [Ollama opt-in](docs/runbook.md#local-ollama-inference) supports a local model or the Qwen 3.5 4B/9B pair, one worker at a time. The operator confirmed live inference from the Pixel with Llama 3.1 and the Qwen pair configuration. Both Qwen models also passed local Pi tool and follow-up checks.

Real Pi mode requires the dedicated `relay` identity and explicit model choices. It can only use the bundled fixture reader. No personal repo registration, shell, writes, worktrees, approval dialogs, interrupted-run resumption, merge or notifications. Production sandboxing, persistent deployment and cloud inference are separate, unverified steps.
