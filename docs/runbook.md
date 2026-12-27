# Operator runbook

Development needs only the [local quickstart](../README.md). The deployment section is **for review, not executed or validated on a live host**. No install or networking changes are performed by the daemon.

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

1. Confirm Tailscale is active on the workstation and phone, Relay is not excluded from its VPN, and the prefilled IP matches `tailscale ip -4`. Review the [risks](security.md). Check grants/ACLs: only the trusted phone should reach this workstation on **TCP 8787**. Narrow grants do not override broader existing allows. Inspect `tailscale serve status` and `ss -ltn 'sport = :8787 or sport = :8080'`; do not displace another service.
2. In a private terminal from the repository root, after installing server dependencies, start the mock with its own state. The token is displayed on first setup; transfer it directly to the phone, not via chat or a URL.

```bash
cd server
export RELAY_ADAPTER=mock RELAY_STATE_DIR="$PWD/.relay/mock"
if [ ! -f "$RELAY_STATE_DIR/token.sha256" ]; then node src/token.ts; fi
node src/main.ts
```

3. Confirm unauthenticated `curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:8080/api/v1/health` returns 401 and verify authenticated mock health as above. **Only after approval**, in a second terminal run this foreground mapping (syntax for Tailscale 1.106.6):

```bash
tailscale serve --tcp=8787 tcp://127.0.0.1:8080
```

4. On the Pixel use the prefilled `http://<workstation Tailscale IPv4>:8787` and token. Tap **Test & save**, confirm Mock, launch a task, disconnect and reopen to verify replay. Verify an unauthorized device cannot connect. Stop **Serve first** with Ctrl+C in the second terminal, verify `tailscale serve status`, then stop Node with Ctrl+C. If a mapping you created remains, remove just that listener with `tailscale serve --tcp=8787 off`. Never use `serve reset` to clean up one port. Rebuild without the property to return to HTTPS-only.

## Optional dedicated service — operator only

1. Inspect [security constraints](security.md) and [the example unit](../deploy/relay.service.example). Review the code, lockfile and resources. Use a host with `/usr/bin/git` and operator-provisioned Node **24.18+ 24.x** at `/opt/relay/node/bin/node` or `/usr/bin/node`, not a personal home or version-manager path. The unit uses `ProtectHome=yes`. Ensure `/opt/relay` is root controlled, the service account is new and has no sudo, keys, privileged groups or access to personal checkouts. Check SELinux labels/policy; don't disable enforcement. The following example assumes a fresh setup and no existing service or conflicting port.

```bash
# From a reviewed, committed revision as a regular user
revision=$(git rev-parse HEAD)
stage=$(mktemp -d)
git archive HEAD server shared | tar -x -C "$stage"
(cd "$stage/server" && npm ci --omit=dev --ignore-scripts)
sudo useradd --system --user-group --home-dir /var/lib/relay --no-create-home --shell /usr/sbin/nologin relay
sudo install -d -m 0700 -o relay -g relay /var/lib/relay
sudo install -d -m 0755 /etc/relay "/opt/relay/$revision"
sudo cp -R "$stage/server" "$stage/shared" "/opt/relay/$revision/"
sudo chown -R root:root "/opt/relay/$revision"
sudo chmod -R u=rwX,go=rX "/opt/relay/$revision"
sudo ln -sT "/opt/relay/$revision" /opt/relay/current
sudo install -m 0644 deploy/relay.service.example /etc/systemd/system/relay.service
sudo systemd-analyze verify /etc/systemd/system/relay.service
sudo systemctl daemon-reload
```

2. Generate the credential **once in a private terminal**, not in journald. Transfer only the displayed token privately to the phone. Start in mock mode and verify locally before considering HTTPS.

```bash
(cd / && sudo -u relay env -i HOME=/var/lib/relay PATH=/opt/relay/node/bin:/usr/bin \
  RELAY_STATE_DIR=/var/lib/relay node /opt/relay/current/server/src/token.ts)
sudo systemctl enable --now relay.service
sudo systemctl status relay.service
sudo journalctl -u relay.service -n 30
ss -ltn 'sport = :8080'    # expected 127.0.0.1 only
```

3. **Only with owner authorization:** inspect existing `tailscale serve status`, MagicDNS, HTTPS certificate setting and grants first. Limit destination TCP 443 to the designated phone/trusted owner devices; confirm an untrusted device is denied. HTTPS certificates can disclose the DNS name via public certificate transparency. Do not displace an existing mapping; the following assumes unused HTTPS port 443 on this node. No Funnel, forwarding, public DNS, firewall or LAN listener is needed.

```bash
tailscale serve --help
tailscale serve status
tailscale serve --bg --https=443 http://127.0.0.1:8080
tailscale serve status
```

Use exactly the reported HTTPS origin (no path) with the [Android client](../android/README.md). Check unauthorized HTTP and WS, two simultaneous sessions, disconnect/replay, follow-up, cancellation and restart in mock mode first. Test on the actual GrapheneOS device; normal certificate validation is mandatory.

4. **Separate approval for live Pi, account, provider and quota:** keep the fixture as the only project. Provision a separate, reviewed, root-owned Pi **1.9.0** CLI outside home, reachable by `relay`, not the owner's installation. Use supported Pi configuration as `relay` with `HOME=/var/lib/relay` and `--agent-dir /var/lib/relay/pi` (0700) for this account only. Do not copy personal tokens. Child environment is limited to HOME, PATH and PI_OFFLINE. Stop the service and create root-owned `/etc/relay/relay.env` using `sudoedit`; these are **placeholders**, not live settings:

```ini
RELAY_ADAPTER=pi
RELAY_PI=/absolute/path/to/approved/pi
RELAY_MODELS=provider/exact-model-id,provider/another-id
RELAY_CONCURRENCY=2
```

Use actual exact IDs, comma-separated, no spaces, no wildcard or thinking suffix. Choose concurrency 1 or 2. `sudo systemctl start relay.service`; verify health and models. A live launch may incur charges. A suitable approved test prompt: “Use fixture_read. Which station comes after River?” Verify tool activity and session isolation. Do not use private data. Revert the adapter to `mock` and restart to stop using Pi.

## Token recovery over SSH

If you're away from the workstation, use an existing trusted SSH connection to your normal operator account. You don't need to enable SSH for the `relay` service account. Relay stores a verifier, so you can **replace** a lost token, not retrieve it. Rotation affects every client using that instance.

1. Use a private, unrecorded terminal. Stopping Relay interrupts active runs. If the token is exposed, stop promptly; otherwise let work finish first.
2. For the dedicated service, run `sudo systemctl stop relay.service`, repeat **only the token command** in step 2 above, then run `sudo systemctl start relay.service`. For a manual mock, stop its temporary forward first, stop Node, then run `node src/token.ts` from `server/` as the same user with the **same `RELAY_STATE_DIR`**. Restart the mock and its approved forward.
3. Enter the newly displayed token in **Settings → Test & save**. Don't put it in a shell command, URL or chat. The running daemon reads its verifier at startup, so generating a new token alone does **not** revoke a live session.

## Recovery and rollback

- Stop requests do not undo effects. Inspect `/var/lib/relay/workspaces/<agent UUID>` and `sessions/<agent UUID>` before any relaunch. Check `systemctl status` and the service cgroup for unexpected workers; never retry paid work blindly.
- Retention: no automatic deletion. Monitor `sudo du -sh /var/lib/relay`. Stop the service before backup, updates or restore. On an encrypted volume make a private snapshot, e.g. `sudo cp -a /var/lib/relay /encrypted/backups/relay-before-update` (new destination). This includes SQLite/WAL, projects, credentials and Pi sessions. Never upload it. For disposable development data, stop and move the entire state directory to a private archive rather than deleting individual files.
- Update: repeat the staging/copy step into a **new** revision directory, retain the prior unit/config and revision, stop, snapshot, then `sudo ln -sfnT "/opt/relay/$revision" /opt/relay/current` and start. Roll back by stopping, switching that symlink back to the previous revision, restoring prior unit/config, moving the failed state aside and `sudo cp -a /encrypted/backups/relay-before-update /var/lib/relay` with the destination absent. Verify ownership, modes and SELinux labels, rotate restored credentials, `sudo systemctl daemon-reload`, then start and verify locally. Never silently discard newer sessions.
- Remove only this mapping if created above: `tailscale serve --https=443 off`, then verify `tailscale serve status`. Do **not** reset unrelated Serve routes. `sudo systemctl disable --now relay.service`; to uninstall remove only `/etc/systemd/system/relay.service`, then `sudo systemctl daemon-reload`. Keep the dedicated account and state isolated pending explicit data-retirement and provider revocation decisions.
