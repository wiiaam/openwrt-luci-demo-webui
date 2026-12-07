#!/usr/bin/env bash
# Sparse-checkout the upstream LuCI packages this demo serves, pinned to a
# known-good commit. Re-run with LUCI_REF=<sha|branch> to try another revision.
set -euo pipefail

LUCI_REPO="${LUCI_REPO:-https://github.com/openwrt/luci.git}"
LUCI_REF="${LUCI_REF:-59a64516b2d899e4c199c7fb915f1d9f9f1983db}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/vendor/luci"

PATHS=(
  modules/luci-base
  modules/luci-mod-status
  modules/luci-mod-network
  modules/luci-mod-system
  applications/luci-app-firewall
  protocols/luci-proto-ipv6
  protocols/luci-proto-ppp
  protocols/luci-proto-wireguard
  libs/luci-lib-uqr
  themes/luci-theme-bootstrap
)

if [[ -f "$DEST/.demo-ref" && "$(cat "$DEST/.demo-ref")" == "$LUCI_REF" ]]; then
  echo "vendor/luci already at $LUCI_REF"
  exit 0
fi

rm -rf "$DEST"
mkdir -p "$DEST"
cd "$DEST"
git init -q
git remote add origin "$LUCI_REPO"
git sparse-checkout init --cone
git sparse-checkout set "${PATHS[@]}"
git fetch -q --depth 1 --filter=blob:none origin "$LUCI_REF"
git checkout -q FETCH_HEAD
echo "$LUCI_REF" > .demo-ref
echo "Fetched LuCI $(git log -1 --format='%h (%cs)') into vendor/luci"
