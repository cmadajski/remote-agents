# Phase 2A — disposable rootless Podman probe

**2026-12-27: offline checks passed; container integration blocked.** No approved local image was available. No Podman runtime command, download, live inference, service change or phone test was performed for 2A. `scratch` remains the only Relay project/profile. This proof is not imported by the daemon. See [ADR 0002](adr/0002-sandbox-recovery-and-git.md) and the [handoff](../PHASE-2-HANDOFF.md).

## Fedora inspection

From an ordinary workstation session, I checked packages, namespace helpers, delegation, labels and the existing store **without** running `podman info`, `images` or `unshare`. Even inspection can initialize storage, locks, runtime directories and a rootless namespace/pause process. This is evidence about the default store, not an inventory of every possible store or proof that mappings work.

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

Type check, 10 baseline backend tests, 3 gate tests and the scripted Pi integration passed. With the probe, 16 backend tests pass. The six [offline probe tests](../server/test/sandbox.test.ts) substitute an in-memory Podman double. They exercise argument and environment construction, actual disposable files and link rejection, step ordering, startup failure, interruption, lost create replies and ownership-checked cleanup. The payload was syntax-checked, **not executed on the host**. `npm run test:sandbox` without an ID and with `-- python:latest` both failed before Podman as intended. No test fixtures remained.

## Next check — explicit operator approval required

Use a trusted, prebuilt Linux Python image with `/usr/local/bin/python3` and the standard library, no secrets, extra mounts or custom startup requirements. Agree on its provenance and **full local image ID** first. Acquiring an image needs separate approval. Only after approval to initialize the local rootless runtime, as the ordinary user with the standard Fedora store:

```bash
/usr/bin/podman --remote=false images --no-trunc --format '{{.ID}} {{.Repository}}:{{.Tag}}'
# Compare with the independently approved 64 lowercase hex digits, not a tag, prefix or manifest digest.
read -rp 'Approved local image ID: ' image_id
(cd server && npm run test:sandbox -- "$image_id")
```

The [local launcher](../server/test/sandbox-local.ts) uses only `/usr/bin/podman` with argument arrays, a minimal environment, 20 s per CLI call and bounded output. This is per-invocation operator approval, **not** an image selection API. The [proof](../server/src/sandbox.ts) checks local rootless Podman, SELinux, seccomp, controllers and the pin, then uses `create --pull=never` and verified IDs. Only the fresh `/tmp/relay-2a-XXXXXX/work` copy is bound and privately relabeled (`:Z`). No repository, model, user-specified paths, shell or fallback. The [fixed Python payload](../server/sandbox-worker.py) is passed as code to the image; never run it directly.

Expected `passed` lines, **not observed on a real container yet**:

1. `read`: read `21`; reject modification and creation with `EROFS`. Check non-root UID/GID, PID namespace, capabilities, no-new-privileges, seccomp, SELinux context, read-only root, private temp, cgroup limits and file-size enforcement. Check traversal, synthetic sibling, host socket, dummy secret and Git sentinels. Require a distinct network namespace, no non-loopback interfaces and no IPv4 routes; no external connection attempted.
2. `write`: only this container gets the synthetic copy writable. Check link attempts cannot reach sentinels, compute and test `42`, verify the host-side copy and unchanged source. `reopen`: a new read-only container sees the retained result, not the previous temp file.
3. `cancel`, `timeout`, `orphan`: after worker readiness, kill the exact container, wait for a short conmon deadline, then simulate losing the third running container's ID and rediscover it by the unique label. Verify cleanup between each step. A simulated lost handle is **not** durable crash recovery.

Requested limits: half a CPU, 128 MiB memory plus 32 MiB swap, 32 PIDs, 16 MiB private tmpfs, 1 MiB per file, no core dumps, 15 s runtime (2 s for timeout). **No aggregate workspace quota**, checkpoint, real project support, concurrent writer protection or service validation. The simple file checks assume an exclusive, quiescent synthetic tree and trusted host account. Do not reuse them as a general project importer. Stop on any failure; do not weaken enforcement or advance to 2B on fixture evidence alone.

## Cleanup and rollback

Normal completion and handled failures remove only verified containers and the generated fixture. A first interrupt requests shutdown before the next launch; in-flight calls and cleanup can take time. If killed or cleanup is uncertain, use the printed fixture path, name and approved image ID. Wait for the deadline, make sure the probe is no longer running, and inspect **only** that name:

```bash
/usr/bin/podman --remote=false container inspect --format '{{.ID}} {{.Name}} {{.Image}} {{index .Config.Labels "dev.relay.probe"}} {{json .Mounts}}' "$name"
```

Match the full ID, `relay-2a-<nonce>` name, image, matching nonce label and exact fixture `work` bind. Only then remove that full container ID with `/usr/bin/podman --remote=false rm --force --time=1 "$id"`. Verify `podman --remote=false container exists "$id"` exits **1**, not a storage error. Remove only that confirmed disposable directory after checking ownership, path and absence of mounts; stop if ambiguous. Never prune/reset, delete user storage or remove an image for this rollback. No service restart or Android change is needed to keep using Phase 1.
