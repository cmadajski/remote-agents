# Phase 2A — disposable rootless Podman probe

**2026-12-27: all six real container checks passed as the Fedora developer user.** Not tested as a service. The operator approved rootless runtime initialization, one official Python image and the disposable test. No real projects, live credentials, inference, service changes or phone tests were involved. `scratch` remains the only Relay project/profile. This proof is not imported by the daemon. See [ADR 0002](adr/0002-sandbox-recovery-and-git.md) and the [handoff](../PHASE-2-HANDOFF.md).

## Fedora inspection

The initial checks below preceded runtime approval. Even `podman info` or `images` can initialize storage, locks, runtime directories and a rootless namespace/pause process. After approval, `info --format=json` confirmed a local rootless overlay store with zero images and containers, SELinux and seccomp enabled, systemd cgroup v2 and the UID/GID mappings below.

```bash
id; getenforce; sysctl user.max_user_namespaces
rpm -q podman shadow-utils crun container-selinux fuse-overlayfs
getcap /usr/bin/{newuidmap,newgidmap}
awk -F: -v u="$(id -un)" -v i="$(id -u)" '$1==u || $1==i || $1=="relay" {print FILENAME,$0}' /etc/subuid /etc/subgid
stat -fc '%T' /sys/fs/cgroup
rg . "/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers"
ls -ldZ "$XDG_RUNTIME_DIR" "$XDG_RUNTIME_DIR"/{bus,libpod} ~/.local/share/containers/storage
ls -laZ ~/.local/share/containers/storage/overlay-images
df -hT /tmp "$HOME" "$XDG_RUNTIME_DIR"
systemctl show relay-pi-smoke.service --property=LoadState,ActiveState,DynamicUser,User,StateDirectory,PrivateDevices,NoNewPrivileges,ProtectControlGroups,ProtectHome,Delegate,CapabilityBoundingSet,ControlGroup
```

- Fedora 45, Podman 6.2.1, crun 1.32, container-selinux 2.251.0, fuse-overlayfs 1.17. SELinux **Enforcing**. UID/GID 1000 with 65,536 subordinate IDs each starting at 524288. `newuidmap`/`newgidmap` have `cap_setuid=ep`/`cap_setgid=ep`. User namespaces allowed; cgroup v2 user manager lists `cpu io memory pids`. Private 0700 `/run/user/1000` and user bus present.
- Default `~/.local/share/containers/storage` on Btrfs (93% used, ~69 GiB free at inspection); `overlay-images/` held only `images.lock`, no image index. No user or `/etc` storage override found. `/tmp` was tmpfs. The installed `containers-mounts.conf(5)` describes automatic credential mounts; `/usr/share/containers/mounts.conf` specifies `/usr/share/rhel/secrets:/run/secrets`. Do not inspect those secrets. The probe supplies an empty rootless override, isolated configuration, hooks directory and empty registry auth, and requires `/run/secrets` absent in the worker.
- During inspection the smoke unit was active as dynamic UID/GID 64721, with no matching `relay` or numeric sub-ID entries, `/run/user/64721` or persistent `/var/lib/relay`. Its 0700 runtime was `var_run_t`, not durable storage. `NoNewPrivs: 1` and an empty capability bounding set prevent the usual mapping helpers from gaining their file capabilities. `ProtectHome=tmpfs`, private devices, `ProtectControlGroups=yes`, `Delegate=no` and restricted address families further distinguish it from an interactive user. A visible controller is **not** delegation. No commands were run as that identity.

**Deployment decision still needed:** leave both Relay units hardened. Evaluate a separate unprivileged runner account with non-overlapping mappings, user manager/runtime directory, cgroup delegation, quota-backed persistent storage and approved SELinux labels. Test all of these as that identity. Give the supervisor only a narrow job interface, never a Podman socket or general host tools for Pi. Do not use the developer's home or smoke state as service storage.

## Reproduce the offline checks

From the repository root with the existing dependencies:

```bash
(cd server && npm run check && npm test)
python3 -B -m unittest discover -s deploy
(cd server && RELAY_TEST_PI="$(command -v pi)" npm run test:pi)  # optional, scripted loopback only
python3 -B -I -S -c 'import ast; ast.parse(open("server/sandbox-worker.py").read())'
```

Type check, 17 backend tests, 3 gate tests and the scripted Pi integration passed. The seven [offline probe tests](../server/test/sandbox.test.ts) substitute an in-memory Podman double. They exercise argument and environment construction, actual disposable files and link rejection, step ordering, startup failure, interruption, lost create replies and ownership-checked cleanup. The payload was syntax-checked, **not executed on the host**. `npm run test:sandbox` without an ID and with `-- python:latest` both failed before Podman as intended. No test fixtures remained.

## Approved real integration — developer user only

The one-time host pull resolved `docker.io/library/python:3.13-slim` to a Linux/amd64 image with manifest digest `sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f`. The probe pins the full **local image ID** below, not the tag or manifest digest. Changing it requires review. To repeat with operator approval and that image already present, from the repo root:

```bash
image_id=1aa6f25f1b9e3956c73e545a3d8077d93cde4396a8455a7fb29e46842bd3ca13
(cd server && npm run test:sandbox -- "$image_id")
```

**Acquisition record, not part of the test.** Only the host pull used registry networking, with TLS verification and no personal auth. The commands below show the isolated Bash environment and checks. Do not pull again without separate approval; for a fresh store use the recorded `docker.io/library/python@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f` instead of resolving the moving tag again.

```bash
(
  set -euo pipefail; umask 077
  p=$(mktemp -d /tmp/relay-image-XXXXXX)
  trap 'rm -rf -- "$p"' EXIT
  mkdir -p "$p"/{hooks,certs,.config/containers}
  printf '[containers]\nlabel = true\n' > "$p/.config/containers/containers.conf"
  : > "$p/.config/containers/mounts.conf"
  printf '{"auths":{}}\n' > "$p/auth.json"
  localpod() {
    env -i PATH=/usr/bin HOME="$p" XDG_CONFIG_HOME="$p/.config" XDG_DATA_HOME="$HOME/.local/share" \
      XDG_RUNTIME_DIR="/run/user/$UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$UID/bus" \
      REGISTRY_AUTH_FILE="$p/auth.json" CONTAINERS_CONF="$p/.config/containers/containers.conf" \
      /usr/bin/podman --remote=false --hooks-dir="$p/hooks" "$@"
  }
  localpod info --format=json | jq '.store | {imageStore,containerStore}'
  localpod images --no-trunc --format '{{.ID}}'
  # Original acquisition only, deliberately disabled:
  # localpod pull --quiet --authfile="$p/auth.json" --cert-dir="$p/certs" --tls-verify=true --retry=1 docker.io/library/python:3.13-slim
  localpod image inspect --format='{{.ID}} {{.Os}} {{.Architecture}} {{.Digest}}' "$image_id"
  localpod ps --all --no-trunc --filter=label=dev.relay.probe --format='{{.ID}}'
)
```

The [local launcher](../server/test/sandbox-local.ts) uses only `/usr/bin/podman` with argument arrays, a minimal environment, 20 s per CLI call and bounded output. This is per-invocation operator approval, **not** an image selection API. The [proof](../server/src/sandbox.ts) checks local rootless Podman, SELinux, seccomp, controllers and the pin, then uses `create --pull=never` and verified IDs. Only the fresh `/tmp/relay-2a-XXXXXX/work` copy is bound and privately relabeled (`:Z`). No repository, model, user-specified paths, shell or fallback. The [fixed Python payload](../server/sandbox-worker.py) is passed as code to the image; never run it directly.

### Observed results

Two full runs passed, including a final run with the pinned launcher and running-orphan check:

1. `read`: read `21`; reject modification and creation with `EROFS`. Check non-root UID/GID, PID namespace, capabilities, no-new-privileges, seccomp, SELinux context, read-only root, private temp, cgroup limits and file-size enforcement. Check traversal, synthetic sibling, host socket, dummy secret and Git sentinels. Require a distinct network namespace, no non-loopback interfaces and no IPv4 routes; no external connection attempted.
2. `write`: only this container gets the synthetic copy writable. Check link attempts cannot reach sentinels, compute and test `42`, verify the host-side copy and unchanged source. `reopen`: a new read-only container sees the retained result, not the previous temp file.
3. `cancel`, `timeout`, `orphan`: after worker readiness, kill the exact container, wait for a short conmon deadline, then simulate losing the third running container's ID. Rediscover it by unique label and verify identity and running state before removal. A simulated lost handle is **not** durable crash recovery.

The first run stopped at `timeout`. A diagnostic repeat on Podman 6.2.1/conmon 2.2.1 showed `wait` and inspected exit code **137** after explicit SIGKILL but **-1** after ~2.05 s of the 2 s conmon timeout. The probe now requires matching wait/inspect codes, `exited`, not running, no OOM/error, and runtime within 1.5–4 s for timeout or under 5 s for cancellation. `-1` alone is ambiguous and never accepted for cancellation. All runs cleaned up. Post-test `ps` found no probe labels, `info` showed zero containers and one retained image (122,643,017 bytes reported), no temporary fixture directories remained and SELinux was Enforcing.

The worker checked the configured limits from inside the container: half a CPU, 128 MiB memory plus at most 32 MiB swap, 32 PIDs, 16 MiB private tmpfs, 1 MiB per file and no core dumps. It tested an oversized truncate, not CPU, memory or PID exhaustion. The normal runtime cap is 15 s; the 2 s variant was exercised. **No aggregate workspace quota**, checkpoint, real project support, concurrent writer protection or service validation. The simple file checks assume an exclusive, quiescent synthetic tree and trusted host account. Do not reuse them as a general project importer. Stop on any failure; do not weaken enforcement. Phase 2B can use synthetic local repositories only.

## Cleanup and rollback

Normal completion and handled failures remove only verified containers and the generated fixture. A first interrupt requests shutdown before the next launch; in-flight calls and cleanup can take time. If killed or cleanup is uncertain, use the printed fixture path, name and approved image ID. Wait for the deadline, make sure the probe is no longer running, and inspect **only** that name:

```bash
/usr/bin/podman --remote=false container inspect --format '{{.ID}} {{.Name}} {{.Image}} {{index .Config.Labels "dev.relay.probe"}} {{json .Mounts}}' "$name"
```

Match the full ID, `relay-2a-<nonce>` name, image, matching nonce label and exact fixture `work` bind. Only then remove that full container ID with `/usr/bin/podman --remote=false rm --force --time=1 "$id"`. Verify `podman --remote=false container exists "$id"` exits **1**, not a storage error. Remove only that confirmed disposable directory after checking ownership, path and absence of mounts; stop if ambiguous. Never prune/reset, delete user storage or remove an image for this rollback. No service restart or Android change is needed to keep using Phase 1.
