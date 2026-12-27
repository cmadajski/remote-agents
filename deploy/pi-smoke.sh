#!/usr/bin/bash
# Operator-only, transient test for a previously paired mock host. Default: print, do not start.
set -euo pipefail
cd "$(dirname "$0")/.."
action=${2:---preview}
if [[ $EUID == 0 || $# -lt 1 || $# -gt 2 || ($action != --preview && $action != --start) ]]; then
  echo 'Usage (as operator): deploy/pi-smoke.sh STAGE [--preview|--start]' >&2
  exit 1
fi
stage=$(realpath -e -- "$1")
verifier=$PWD/server/.relay/mock/token.sha256
if [[ ${stage%/*} != "$PWD/.relay/releases" || ! -x $stage/runtime/node_modules/.bin/pi ||
      ! -x $stage/runtime/node_modules/.bin/node || ! -f $stage/server/src/main.ts ||
      $stage =~ [^a-zA-Z0-9./_-] || -L $verifier || ! -f $verifier ||
      $(stat -c '%u:%a:%s:%h' "$verifier") != "$EUID:600:32:1" ]]; then
  echo 'Need a tested release under .relay/releases and a private mock verifier.' >&2
  exit 1
fi
# Hide all of home except the read-only release. Load only the verifier, not the token or mock DB.
run=(/usr/bin/systemd-run --unit=relay-pi-smoke --collect --service-type=exec --expand-environment=no
  -p DynamicUser=yes -p User=relay -p RuntimeDirectory=relay-pi-smoke -p RuntimeDirectoryMode=0700
  -p RuntimeMaxSec=90min -p TimeoutStopSec=15 -p KillMode=mixed -p UMask=0077
  -p ProtectHome=tmpfs -p TemporaryFileSystem=/opt:ro -p "BindReadOnlyPaths=$stage:/opt/relay/current"
  -p "LoadCredential=verifier:$verifier" -p ProtectSystem=strict -p PrivateTmp=yes -p PrivateDevices=yes
  -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectControlGroups=yes -p ProtectKernelTunables=yes
  -p 'RestrictAddressFamilies=AF_INET AF_UNIX' -p IPAddressDeny=any -p IPAddressAllow=localhost
  -p MemoryMax=2G -p CPUQuota=200% -p TasksMax=128 -p LimitCORE=0
  -E HOME=/run/relay-pi-smoke -E RELAY_STATE_DIR=/run/relay-pi-smoke -E RELAY_ADAPTER=pi-fixture
  -E RELAY_PI=/opt/relay/current/runtime/node_modules/.bin/pi
  --working-directory=/opt/relay/current/server /usr/bin/bash -euc '
    /usr/bin/install -m 0600 "$CREDENTIALS_DIRECTORY/verifier" "$RELAY_STATE_DIR/token.sha256"
    exec /opt/relay/current/runtime/node_modules/.bin/node src/main.ts')
if [[ $action != --start ]]; then
  printf 'Preview only: sudo'; printf ' %q' "${run[@]}"; printf '\n'
  exit 0
fi
listeners=$(ss -Hltn 'sport = :8080 or sport = :8787')
if [[ -n $listeners || -e /run/relay-pi-smoke ]] || getent passwd relay >/dev/null || getent group relay >/dev/null; then
  echo 'Expected unused ports 8080/8787, unused runtime directory and no existing relay account.' >&2
  exit 1
fi
exec sudo -- "${run[@]}"
