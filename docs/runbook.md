# Operator runbook

Development needs only the [local quickstart](../README.md). Staging is unprivileged. **Systemd startup, tailnet exposure and live inference each require explicit operator approval.** The operator confirmed the transient unit on Fedora and the Pixel with scripted Pi, local Llama 3.1 and the Qwen 3.5 pair configuration. Parallel sessions and independent cancellation were tested with scripted Pi; the live Ollama unit uses one worker. The persistent installation has not been tested. The daemon does not install anything or configure Tailscale.

For the separate [Phase 2A sandbox probe](sandbox-probe.md), start with offline fixtures. Running real containers needs approval and a pinned local image. Do not run it in the smoke service.

For [Phase 2B](project-workspaces.md), run `(cd server && node --test test/projects.test.ts)` to exercise registration, independent branches and writer exclusion entirely on synthetic local repositories. No live checkout, service or Podman is required.

For [Phase 2C](recovery.md), run `(cd server && node --test test/recovery.test.ts)` for synthetic checkpoints, interruption, disk pressure and restore after tree deletion. The proof is local to the test registry. Do not apply it to the daemon's state.

For [Phase 2D](coding-tools.md), use `(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:coding)` for real Pi with a scripted local provider and a Podman double. The separate real-container option requires fresh operator approval. Never launch `coding-worker.py` on the host.

For [Phase 2E](review-demo.md), use `(cd server && node --test test/review*.test.ts)` for synthetic diffs, authenticated review, migration, stale decisions and restart. `npm run review-demo` is an optional **separate mock** walkthrough, not a service flag or a real project provider. Normal `npm start` does not expose these routes.

For [Phase 2F](publication.md), `(cd server && node --test test/publication.test.ts)` exercises verified commits, rejected pushes and explicit retry with real Git, synthetic bundles and **only temporary local bare destinations**. Included in `npm test`. No daemon, network transport, credential, Podman or GitHub access. Never substitute a user repo or reuse a 2E review receipt.

For [Phase 2G](publication-demo.md), `(cd server && node --test test/publication-api.test.ts)` exercises the authenticated publication fixture. The [offline JVM integration](publication-demo.md#reproduce-without-a-listener-or-device) runs Android client requests through Fastify and disposable local Git without a listener. `npm run publication-demo` is a separate opt-in mock only. Use a **fresh private test root**; never point a service or the 2E mock at its state. Inspect uncertain results, never automatically replay.

For [Phase 2H](coding-publication.md), follow the opt-in Gradle check with absolute Node and Pi paths. It tests Kotlin against real Pi with a fixed loopback provider and simulated container operations. Only the in-process test bridge injects this fixture. No real Podman or inference.

For [Phase 2I](dashboard.md), `GET /history` and `GET /host` are authenticated reads; older hosts omit the capabilities. Even the mock samples real aggregate Linux resources where available. `(cd server && node --test test/dashboard.test.ts)` exercises both, with no listener or service changes.

For [Phase 2K](input-fixture.md), `(cd server && node --test test/input.test.ts)` exercises bounded confirmations with an offline RPC peer. `(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:input)` checks approval, denial and cancellation on real Pi with a scripted loopback provider. No service option, inference, new database migration or phone UI.

For [Phase 2L](input-fixture.md#phase-2l--kotlin-replay-and-explicit-answers), run the offline JVM state checks and optionally the Kotlin-to-Pi pipe test with explicit absolute Node and Pi paths. No device, live provider or server configuration required. An HTTP acknowledgement is not evidence of Pi execution.

For [Phase 2M](input-fixture.md#phase-2m--fixture-only-compose-dialog), the same JVM checks exercise the station dialog controller. Assemble the instrumentation APK offline to compile the interaction tests only. No live test host, device installation or new approval route.

For [Phase 2N](input-fixture.md#phase-2n--offline-detail-stream), `(cd android && ./gradlew --offline :app:testDebugUnitTest --tests dev.relay.app.DetailStreamTest --rerun)` drives foreground changes, stream gaps and lost replies through scripted socket callbacks and intercepted REST. No device, listener or Pi opt-in.

For [Phase 2O](input-fixture.md#phase-2o--scripted-pi-through-the-detail-stream), run `InputStreamIntegrationTest` with the same absolute Node and Pi opt-ins as 2L. Verify one executed, zero skipped. It carries Fastify-injected WebSocket frames and REST over pipes. No Relay listener or phone setup; only the temporary scripted model listens on loopback.

For [Phase 2P](publication-demo.md#phase-2p--publication-through-the-detail-stream) and [2Q](publication-demo.md#phase-2q--rejected-push-recovery), run `PublicationStreamIntegrationTest` with only the absolute Node path opt-in from 2G. Verify four executed, zero skipped. The tests drop or delay replies and exercise real Git rejection against a disposable bare destination. A retained local commit requires fresh push-only review, not another commit. No Pi, device, listener or external remote.

## Local exercise

With the mock running, use a second private Bash terminal with `curl`, `uuidgen` and `jq`. Keep shell tracing off. Read the Relay token interactively; do not put it on a command line or in a URL.

```bash
set +x
read -rsp 'Relay token: ' token; echo
base=http://127.0.0.1:8080/api/v1
relay() { printf 'Authorization: Bearer %s\n' "$token" | curl -fsS --header @- "$@"; }
curl -s -o /dev/null -w '%{http_code}\n' "$base/health"  # 401
relay "$base/health" | jq .  # confirm mock
relay "$base/projects" | jq .
relay "$base/models" | jq .
key=$(uuidgen)
body='{"projectId":"scratch","executionProfileId":"scratch","modelId":"mock/fixture","prompt":"Read the stations"}'
id=$(relay -H "Idempotency-Key: $key" --json "$body" "$base/agents" | jq -er .id)
relay "$base/agents/$id" | jq .
relay "$base/agents/$id/events?after=0" | jq .
# After run.settled, ask for another turn. Reuse this key if this request times out.
follow=$(uuidgen)
relay -H "Idempotency-Key: $follow" --json '{"prompt":"Which station follows River?"}' "$base/agents/$id/messages" | jq .
run=$(relay "$base/agents/$id" | jq -er .runId)
relay -X POST -H "X-Relay-Run-Id: $run" "$base/agents/$id/cancel" | jq .
unset token
```

The mock responds in ~4s. Special mock-only prompts: `/wait` (stop manually), `/error`, `/exit` (interrupted), `/input` (unsupported, fails closed). Restart with the same state and token to inspect history. Nonterminal runs including queued ones become interrupted, not automatically retried. A second daemon cannot reconcile an active database. No real repositories are involved.

## Temporary HTTP over Tailscale

No MagicDNS or HTTPS certificates required. For the [personal debug APK](../android/README.md#optional-http-debug-build) only. The daemon still binds **only** `127.0.0.1:8080`. Tailscale Serve forwards tailnet TCP 8787 to it; both HTTP and WebSocket upgrades use the same tunnel. TCP forwarding avoids HTTP virtual-host routing when using a numeric IP. This is not Funnel.

1. Confirm Tailscale is active on the workstation and phone, Relay is not excluded from its VPN, and the prefilled IP matches `tailscale ip -4`. Review the [risks](security.md). Check grants/ACLs: only the trusted phone should reach this workstation on **TCP 8787**. Narrow grants do not override broader existing allows. Inspect `tailscale serve status --json` (including `Foreground`) and `ss -ltn 'sport = :8787 or sport = :8080'`; do not displace another service.
2. In a private terminal from the repository root, after installing server dependencies, start the mock with its own state. The token is displayed on first setup; transfer it directly to the phone, not via chat or a URL.

```bash
cd server
export RELAY_ADAPTER=mock RELAY_STATE_DIR="$PWD/.relay/mock"
if [ ! -f "$RELAY_STATE_DIR/token.sha256" ]; then node src/token.ts; fi
( echo "Backend PID: $BASHPID"; exec node src/main.ts )
```

3. Confirm unauthenticated `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/v1/health` returns 401 and verify authenticated mock health as above. **Only after approval**, in a second terminal from the repository root use the [foreground gate](../deploy/pixel_serve.py) as an unprivileged Tailscale operator (Linux, Python 3.11+, Tailscale 1.106.6). Verify the **phone's** Tailscale IPv4 on the phone; it is not the workstation IP.

```bash
read -rp 'Verified Pixel Tailscale IPv4: ' phone
read -rp 'Relay backend PID: ' pid  # or use the systemd MainPID below
python3 -B deploy/pixel_serve.py --phone "$phone" --backend-pid "$pid"
```

Serve prepends PROXY v1 with the tailnet peer address. The loopback gate rejects mismatched peers **before** forwarding HTTP or WebSocket traffic. It checks the unauthenticated 401, watches the supplied PID and ends forwarding on backend exit, terminal hangup, Ctrl+C or after 90 minutes. It does not stop the backend. A broad tailnet allow still permits TCP handshakes, not access to Relay. Do not forward directly to 8080 or enable Funnel. This temporary mitigation does not replace narrow grants for permanent use.

4. On the Pixel use the prefilled `http://<workstation Tailscale IPv4>:8787` and token. Tap **Test & save**, confirm Mock, launch a task, disconnect and reopen to verify replay. Verify an unauthorized device cannot connect. Stop **Serve first** with Ctrl+C in the second terminal, verify `tailscale serve status --json` and `ss -ltn 'sport = :8787'`, then stop Node with Ctrl+C. If a mapping you created remains, remove just that listener with `tailscale serve --tcp=8787 off`. Never use `serve reset` to clean up one port. Rebuild without the property to return to HTTPS-only.

## Stage a release without installing it

Fedora x86-64, `/usr/bin/git`, Node 24.18+ (24.x), npm 12, Python 3.11+, systemd-analyze and Bubblewrap with unprivileged user namespaces. Review `server/` and `deploy/runtime/` lockfiles. From the repository root as a regular user:

```bash
stage=$(deploy/stage.sh) && printf 'Tested stage: %s\n' "$stage"
```

[Staging](../deploy/stage.sh) archives only committed `server`, `shared` and `deploy` files and installs locked production dependencies with npm lifecycle scripts disabled. Node 24.18.0 and Pi 1.9.0 come from public packages, not personal installations. The runtime pins protobufjs per Pi and overrides minimatch and semver to patched versions; npm audit doesn't inspect code bundled inside the CLI. Review again before deployment. After npm installation, the static unit check, gate tests and real-CLI tests (including fake Ollama on the namespace's private port 11434) run inside an isolated namespace with loopback only, no home or host credentials and read-only release files. This tests neither systemd startup nor a live model. The resulting directory under ignored `.relay/releases/` is ~362 MiB. Don't modify it while in use. Remove only that specific stage when no longer used.

## Temporary Pixel test with the real Pi CLI

**Optional, operator only, not a live provider.** This path reuses the previously paired development mock's **verifier only**. No account or service is installed permanently. A transient systemd unit allocates a non-root `relay` identity for up to 90 minutes, mounts the tested stage read-only, hides home, requests loopback-only IP access via cgroup BPF and keeps disposable state in `/run/relay-pi-smoke`. Requires systemd dynamic users/NSS, a private `server/.relay/mock/token.sha256` and no existing `relay` user/group. No host secrets, repositories or personal prompts in this test. The trusted operator still owns the stage.

1. Stage as above and inspect `deploy/pi-smoke.sh "$stage"` (preview only). Verify the saved phone pairing is still trusted. Stop any earlier test's **forward first**, then backend; confirm both ports are free. Do not stop unrelated processes.
2. **After explicit approval**, run from the same operator terminal. The `--start` command invokes sudo for the transient service only. Fedora blocks systemd from reading `user_home_t` files (`243/CREDENTIALS`). The launcher copies only the 32-byte verifier to a unique 0600 file under the operator's private `/run/user/<uid>` and removes it on return, including startup failure. `LoadCredential` imports that copy before the service starts. If SELinux, cgroup BPF, account resolution or mount protections fail, stop and investigate; don't loosen them.

```bash
deploy/pi-smoke.sh "$stage" --start
systemctl status relay-pi-smoke.service
sudo journalctl -u relay-pi-smoke.service -n 30
ss -ltn 'sport = :8080'  # 127.0.0.1 only; check log for pi-fixture
pid=$(systemctl show -p MainPID --value relay-pi-smoke.service)
```

3. **With separate forwarding approval**, use the verified phone IP and this `pid` in step 3 of [temporary HTTP](#temporary-http-over-tailscale). Reopen Relay on the Pixel. The mock list will be replaced by a new empty history. Confirm **Pi • scripted test only** (`relay-fixture/stations`) on New agent. A general Pi cost warning can still appear. Launch `Read the stations`, background Relay and return: look for `fixture_read`, one scripted answer ending in Summit and success. A follow-up should show turn 2, a second agent turn 1. Start `/wait A` and `/wait B`, then stop them independently. No prompt is sent to a live model.
4. Roll back: exit the gate first and verify TCP 8787 is gone, then `sudo systemctl stop relay-pi-smoke.service` if still running. Check port 8080 and `getent passwd relay` again. Stopping or expiry discards **all** transient history and workspaces. Restart the prior manual mock and its approved gate to recover the earlier list. Nothing updates the existing mock verifier, the installed app or your Pi configuration.

## Local Ollama inference

**Separate opt-in for a real model.** Start only after approving the local model and workstation load. This uses the same 90-minute transient unit, private mock verifier and scratch-only tool as the scripted test. No model downloads, provider sign-in, persistent setup or change to Ollama. The server and model must already be installed and trusted. Ollama consumes resources **outside** the Relay cgroup. Check available RAM/GPU capacity and that port 11434 belongs to the intended local service. Never point this test at a remote or shared proxy.

1. Use a fresh [stage](#stage-a-release-without-installing-it). Choose one exact installed tool-capable local `model:tag` or the explicit Qwen pair below. Preview with `deploy/pi-smoke.sh "$stage" --preview --ollama llama3.1:latest`. Without a model flag the default is scripted Pi. Finish outstanding work, stop the prior gate and stop the prior transient unit; switching discards its temporary sessions.
2. With explicit approval, run this example from the repo root. The launcher checks `/api/tags` and `/api/show` at `127.0.0.1:11434` before allowing launches. Missing, remote-marked, unverified thinking-capable or tool-less models fail closed. No prompt is generated at startup.

```bash
deploy/pi-smoke.sh "$stage" --start --ollama llama3.1:latest
systemctl status relay-pi-smoke.service
sudo journalctl -u relay-pi-smoke.service -n 15  # local Ollama metadata verified, then pi
pid=$(systemctl show -p MainPID --value relay-pi-smoke.service)
```

3. With forwarding approval, start [the same phone gate](#temporary-http-over-tailscale) against the **new** PID. On New agent check the only model is `ollama/llama3.1:latest`. Launch `Use fixture_read exactly once. Which station follows River? Answer with just the name.` Verify the tool succeeds and the model answers `Summit`. Do not count the answer alone as a successful tool call. Follow up with `Which station came first?` Expect `Orchard`. `/wait` is not a live-model command. A second launch queues behind the first.
4. Stop the gate first, then `sudo systemctl stop relay-pi-smoke.service` and verify as for the scripted test. This does not unload Ollama models or stop the operator's Ollama service. For rollback start the scripted variant without model flags and reconnect only with operator approval.

### Qwen 3.5 model selection

On Ollama **0.33.3**, use `--ollama qwen3.5:4b` or `--ollama qwen3.5:9b` for one model, or use this instead of the Llama start command to enable both:

```bash
deploy/pi-smoke.sh "$stage" --preview --qwen-pair
deploy/pi-smoke.sh "$stage" --start --qwen-pair
```

Both exact local tags must be present for the pair. No fallback, automatic download or thinking mode. The model picker in **New agent** sets the model for that session, not the whole host. Start a separate agent to compare models. Run the same tool and follow-up check above for each. The service still runs only one worker at a time, and the generic Pi provider warning still appears in Android.

Before changing the Ollama version, retest the [thinking-off setting](security.md) with an isolated scratch session. On this host both Q4_K_M models called `fixture_read` once, answered Summit and followed up with Orchard without another read. The native Pi JSONL assistant messages contained no thinking blocks in those checks. Only the fixed scratch prompts were tested. Downloaded models outlive Relay; if the separately downloaded 9B is no longer wanted, stop runs using it, verify no other clients rely on it, then the operator can run `ollama rm qwen3.5:9b` on the local host. Leave the prior 4B installation in place.

## Optional dedicated service — operator only

1. Inspect [security constraints](security.md) and [the example unit](../deploy/relay.service.example). The unit uses `ProtectHome=yes`. Ensure `/opt/relay` is root controlled, the service account is new and has no sudo, keys, privileged groups or access to personal checkouts. Check SELinux labels/policy; don't disable enforcement. The following example assumes a fresh setup and no existing service or conflicting port. Stage as above; stop if staging fails.

```bash
revision=$(git rev-parse HEAD)
test -n "$stage" && test -x "$stage/runtime/node_modules/.bin/node" || exit 1
sudo useradd --system --user-group --home-dir /var/lib/relay --no-create-home --shell /usr/sbin/nologin relay
sudo install -d -m 0700 -o relay -g relay /var/lib/relay
sudo install -d -m 0755 /etc/relay "/opt/relay/$revision"
sudo cp -R "$stage/server" "$stage/shared" "$stage/runtime" "/opt/relay/$revision/"
sudo chown -R root:root "/opt/relay/$revision"
sudo chmod -R u=rwX,go=rX "/opt/relay/$revision"
sudo ln -sT "/opt/relay/$revision" /opt/relay/current
sudo install -m 0644 "$stage/relay.service" /etc/systemd/system/relay.service
sudo restorecon -RF /opt/relay /etc/relay /var/lib/relay /etc/systemd/system/relay.service
sudo systemd-analyze verify /etc/systemd/system/relay.service
sudo systemctl daemon-reload
```

2. Generate the credential **once in a private terminal**, not in journald. Transfer only the displayed token privately to the phone. Start in mock mode and verify locally before considering HTTPS.

```bash
(cd / && sudo -u relay env -i HOME=/var/lib/relay PATH=/opt/relay/current/runtime/node_modules/.bin:/usr/bin \
  RELAY_STATE_DIR=/var/lib/relay node /opt/relay/current/server/src/token.ts)
sudo systemctl enable --now relay.service
sudo systemctl status relay.service
sudo journalctl -u relay.service -n 30
ss -ltn 'sport = :8080'    # expected 127.0.0.1 only
```

To use real Pi with **scripted** responses on the persistent service, stop the forward and service and set only `RELAY_ADAPTER=pi-fixture` in `/etc/relay/relay.env` with `sudoedit`. Do not set `RELAY_MODELS`. Start and verify the service again. History, workspaces and sessions now persist separately in `/var/lib/relay/pi-fixture`. Switch back to `mock` with the same procedure. For a temporary HTTP connection use the [phone gate](#temporary-http-over-tailscale) and the service MainPID; the HTTPS option below is not required for the pinned debug app.

3. **Optional HTTPS, only with owner authorization:** inspect existing `tailscale serve status`, MagicDNS, HTTPS certificate setting and grants first. Limit destination TCP 443 to the designated phone/trusted owner devices; confirm an untrusted device is denied. HTTPS certificates can disclose the DNS name via public certificate transparency. Do not displace an existing mapping; the following assumes unused HTTPS port 443 on this node. No Funnel, forwarding, public DNS, firewall or LAN listener is needed.

```bash
tailscale serve --help
tailscale serve status
tailscale serve --bg --https=443 http://127.0.0.1:8080
tailscale serve status
```

Use exactly the reported HTTPS origin (no path) with the [Android client](../android/README.md). Check unauthorized HTTP and WS, two simultaneous sessions, disconnect/replay, follow-up, cancellation and restart in mock mode first. Test on the actual GrapheneOS device; normal certificate validation is mandatory.

4. **Separate approval for live Pi, account, provider and quota:** keep the fixture as the only project. Use the staged root-owned Pi **1.9.0** CLI, not the owner's installation. The example unit requests `IPAddressDeny=any` except loopback. An external provider needs a **separately approved** egress policy; `RELAY_MODELS` alone does not grant network access. Use supported Pi configuration as `relay` with `HOME=/var/lib/relay` and `--agent-dir /var/lib/relay/pi` (0700) for this account only. Do not copy personal tokens. Child environment is limited to HOME, PATH and PI_OFFLINE. Stop the service and create root-owned `/etc/relay/relay.env` using `sudoedit`; these are **placeholders**, not live settings:

```ini
RELAY_ADAPTER=pi
RELAY_MODELS=provider/exact-model-id,provider/another-id
RELAY_CONCURRENCY=2
```

Use actual exact IDs, comma-separated, no spaces, no wildcard or thinking suffix. A single tag separator is supported for `ollama/name:tag`. Choose concurrency 1 or 2. `sudo systemctl start relay.service`; verify health and models. A live launch may incur charges. A suitable approved test prompt: “Use fixture_read. Which station comes after River?” Verify tool activity and session isolation. Do not use private data. Revert the adapter to `mock` and restart to stop using Pi.

## Token recovery over SSH

If you're away from the workstation, use an existing trusted SSH connection to your normal operator account. You don't need to enable SSH for the `relay` service account. Relay stores a verifier, so you can **replace** a lost token, not retrieve it. Rotation affects every client using that instance.

1. Use a private, unrecorded terminal. Stopping Relay interrupts active runs. If the token is exposed, stop promptly; otherwise let work finish first.
2. For the dedicated service, run `sudo systemctl stop relay.service`, repeat **only the token command** in step 2 above, then run `sudo systemctl start relay.service`. For a manual mock, stop its temporary forward first, stop Node, then run `node src/token.ts` from `server/` as the same user with the **same `RELAY_STATE_DIR`**. Restart the mock and its approved forward.
3. Enter the newly displayed token in **Settings → Test & save**. Don't put it in a shell command, URL or chat. The running daemon reads its verifier at startup, so generating a new token alone does **not** revoke a live session.

## Recovery and rollback

For [Phase 2J](offline-copy.md), run `(cd server && node --test test/offline-copy.test.ts)` for an actual lost-source drill with a stopped disposable publication fixture. It checks the registry, SQLite, commit receipts, old checkpoint, history and replay. This narrow plaintext copy library is **not** a backup command for service data or live state.

**SQLite upgrade:** this version runs `001.sql` then `002.sql` on a new database, or `002.sql` once under exclusive ownership on version 1, including ordinary scratch hosts. Existing agents get profile `scratch` and no environment; keys, sequences and sessions are retained. Older builds reject version 2. Stop and snapshot the complete private state **before** upgrading. To downgrade, keep the new state aside and restore the pre-upgrade copy with the old binary; never edit `user_version` or remove a WAL by hand.

**Current daemon scope:** these are manual operator procedures. There is no automatic scratch checkpoint or GitHub backup. The [2C recovery library](recovery.md) is separate and synthetic only. The 90-minute test service deletes its state on stop or expiry; do not use it for valuable work. The [Phase 2 recovery design](adr/0002-sandbox-recovery-and-git.md) requires separate durable storage and a tested restore path before real editing.

- Stop requests do not undo effects. Inspect `/var/lib/relay/workspaces/<agent UUID>` and `sessions/<agent UUID>` before any relaunch. Check `systemctl status` and the service cgroup for unexpected workers; never retry paid work blindly.
- Persistent service retention: no automatic deletion. Monitor `sudo du -sh /var/lib/relay`. Stop the service before backup, updates or restore. On an encrypted volume make a private snapshot, e.g. `sudo cp -a /var/lib/relay /encrypted/backups/relay-before-update` (new destination). This includes SQLite/WAL, projects, credentials and Pi sessions. Never upload it. For disposable development data, stop and move the entire state directory to a private archive rather than deleting individual files.
- Update: repeat the staging/copy step into a **new** revision directory, retain the prior unit/config and revision, stop, snapshot, then `sudo ln -sfnT "/opt/relay/$revision" /opt/relay/current` and start. Roll back by stopping, switching that symlink back to the previous revision, restoring prior unit/config, moving the failed state aside and `sudo cp -a /encrypted/backups/relay-before-update /var/lib/relay` with the destination absent. Verify ownership, modes and SELinux labels, rotate restored credentials, `sudo systemctl daemon-reload`, then start and verify locally. Never silently discard newer sessions.
- Remove only this mapping if created above: `tailscale serve --https=443 off`, then verify `tailscale serve status`. Do **not** reset unrelated Serve routes. `sudo systemctl disable --now relay.service`; to uninstall remove only `/etc/systemd/system/relay.service`, then `sudo systemctl daemon-reload`. Keep the dedicated account and state isolated pending explicit data-retirement and provider revocation decisions.
