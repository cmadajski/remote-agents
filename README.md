# Relay

Private, single-user Android client and Fedora supervisor for Pi agents. **Scratch milestone, not for real repositories.** Agents live on the host; closing the phone doesn't cancel them. The daemon defaults to a deterministic mock and only listens on `127.0.0.1:8080`.

**Phase 2D offline:** [scoped coding tools](docs/coding-tools.md) passed scripted Pi RPC tests over a Podman double, using [synthetic Git workspaces](docs/project-workspaces.md) and [verified recovery points](docs/recovery.md). The [2A rootless Podman probe](docs/sandbox-probe.md) passed separately as the developer user. Testing the new tools in real containers needs approval. These proofs are not connected to the daemon. Only `scratch` is enabled. See the [session handoff](PHASE-2-HANDOFF.md) and [workspace, recovery and Git design](docs/adr/0002-sandbox-recovery-and-git.md). The planned workflow is to register an existing desktop clone, protect isolated agent edits with local checkpoints, then review, commit and explicitly push a separate branch to GitHub from the Pixel. No repository browser or clone-on-demand.

## Local quickstart

Linux, Node **24.18+ (24.x)** and `/usr/bin/git`. No Android tooling, provider credentials, Pi installation or Tailscale required for the default tests.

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
- [Android](android/README.md): HTTPS by default, Keystore-protected token, dark Compose list, launch and agent detail. Requires JDK 17 and SDK 36. For a personal debug build without certificates, see [HTTP over Tailscale](docs/runbook.md#temporary-http-over-tailscale). On API 37 the operator confirmed real Pi with a scripted model: launch, tool output, background/reconnect, follow-up, parallel sessions and independent stops.
- [Protocol](docs/api.md) · [Pi decision](docs/adr/0001-agent-backend.md) · [Security boundary](docs/security.md) · [Operator runbook](docs/runbook.md).

**Planned: [QR code pairing](android/README.md#planned-qr-code-pairing).** Scan a one-time code on the workstation instead of typing a bearer token. Until then, use manual setup or [rotate a lost token over SSH](docs/runbook.md#token-recovery-over-ssh).

[Stage and check a pinned Fedora release](docs/runbook.md#stage-a-release-without-installing-it) with `deploy/stage.sh`. A [temporary Pixel test](docs/runbook.md#temporary-pixel-test-with-the-real-pi-cli) can use real Pi with a **scripted local model** and the existing mock pairing. It requires operator approval, not a provider account. The [Ollama opt-in](docs/runbook.md#local-ollama-inference) supports a local model or the Qwen 3.5 4B/9B pair, one worker at a time. The operator confirmed live inference from the Pixel with Llama 3.1 and the Qwen pair configuration. Both Qwen models also passed local Pi tool and follow-up checks.

Real Pi mode requires the dedicated `relay` identity and explicit model choices. It can only use the bundled fixture reader. No personal repo registration, shell, writes, worktrees, approval dialogs, interrupted-run resumption, merge or notifications. Production sandboxing, persistent deployment and cloud inference are separate, unverified steps.
