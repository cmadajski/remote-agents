#!/usr/bin/bash
# Produce a tested release directory from a committed revision. Never use sudo here.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if [[ $EUID == 0 || $(uname -sm) != 'Linux x86_64' ]]; then
  echo 'Stage as a regular user on x86-64 Linux.' >&2
  exit 1
fi
revision=$(git rev-parse --verify HEAD)
git diff --quiet "$revision" -- server shared deploy || {
  echo 'Commit changes to server/, shared/ and deploy/ before staging.' >&2
  exit 1
}
mkdir -p .relay/releases
stage=$(mktemp -d "$PWD/.relay/releases/$revision.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git archive "$revision" server shared deploy | tar -x -C "$stage"
for package in server deploy/runtime; do
  (cd "$stage/$package" && npm ci --ignore-scripts --omit=dev --no-audit --no-fund) >&2
done
mv "$stage/deploy/runtime" "$stage/runtime"
cp "$stage/deploy/relay.service.example" "$stage/relay.service"
# The stage has no state or secrets. Allow a dedicated UID to read its read-only bind mount.
chmod -R u=rwX,go=rX "$stage"
# Keep the checks independent of host listeners, home, Pi and the build-time Node installation.
bwrap --unshare-all --unshare-user --unshare-net --disable-userns --die-with-parent --new-session \
  --clearenv --ro-bind /usr /usr --symlink usr/lib64 /lib64 --symlink usr/lib /lib --symlink usr/bin /bin \
  --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --ro-bind "$stage" /opt/relay/current \
  --setenv PATH /opt/relay/current/runtime/node_modules/.bin:/usr/bin --setenv HOME /tmp \
  --setenv RELAY_TEST_PI /opt/relay/current/runtime/node_modules/.bin/pi \
  --chdir /opt/relay/current/server -- /usr/bin/bash -euc '
    test "$(node --version)" = v24.18.0
    test ! -e /home
    systemd-analyze verify --man=no --generators=no ../relay.service
    python3 -B -m unittest discover -s ../deploy
    node --test test/pi-local.ts test/ollama-local.ts
  ' >&2
trap - EXIT
printf '%s\n' "$stage"
