#!/usr/bin/env bash
# Bootstrap Node and the native build prerequisites before running the shared
# installer. Run as the service owner; only OS package operations use sudo.
set -euo pipefail
umask 077

boss_source=${BASH_SOURCE[0]:-}
if [ -n "$boss_source" ] && [ -f "$(dirname "$boss_source")/../package.json" ]; then
  boss_checkout=$(cd "$(dirname "$boss_source")/.." && pwd -P)
else
  boss_checkout="$HOME/.local/share/boss-agent"
fi
boss_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}
case "$(uname -s)" in
  Linux)
    command -v apt-get >/dev/null
    boss_platform=linux
    boss_root apt-get update
    boss_root env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get install -y --no-install-recommends ca-certificates curl git tar gzip python3 build-essential pkg-config bison libevent-dev libncurses-dev tmux util-linux ncurses-bin dbus-user-session
    boss_uid=$(id -u)
    boss_root loginctl enable-linger "$boss_uid"
    boss_root systemctl start "user@$boss_uid.service"
    export XDG_RUNTIME_DIR="/run/user/$boss_uid"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
    ;;
  Darwin)
    boss_platform=darwin
    command -v brew >/dev/null
    xcode-select -p >/dev/null
    brew install git python make
    ;;
  *) uname -s >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64) boss_arch=x64 ;;
  aarch64|arm64) boss_arch=arm64 ;;
  *) uname -m >&2; exit 1 ;;
esac
mkdir -p "$boss_checkout/.tmp"
boss_stage=$(mktemp -d "$boss_checkout/.tmp/bootstrap.XXXXXX")
trap 'rm -rf -- "$boss_stage"' EXIT
if [ ! -e "$boss_checkout/.git" ]; then
  git -C "$boss_checkout" init --quiet
  git -C "$boss_checkout" remote add origin https://github.com/xqly/boss-agent-oss.git
  git -C "$boss_checkout" fetch origin main
  git -C "$boss_checkout" switch --create main --track origin/main
fi
boss_tools="$HOME/.local/share/boss-tools"; boss_runtime="$HOME/.local/share/boss-node"; boss_minimum=24.9
# The checkout's native modules load only in the Node they were built for, the one its
# services run: installing over them stays on that one.
for boss_unit in "$HOME"/.config/systemd/user/boss-{leader,hq}.service; do
  boss_serving=$(sed -n "s|^ExecStart=\"\{0,1\}\(/[^ \"]*\)/bin/node\"\{0,1\} \"\{0,1\}$boss_checkout/packages/cli/dist/main[.]js.*|\1|p" "$boss_unit" 2>/dev/null) || true
  if [ -n "$boss_serving" ]; then boss_runtime=$boss_serving; boss_minimum=22.13; break; fi
done
if [ ! -x "$boss_runtime/bin/node" ] || ! "$boss_runtime/bin/node" -e 'const [a,b]=process.versions.node.split(".").map(Number), [c,d]=process.argv[1].split(".").map(Number); process.exit(a>c || a===c && b>=d ? 0 : 1)' "$boss_minimum"; then
  curl --fail --silent --show-error --location --connect-timeout 15 --max-time 60 https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$boss_stage/SHASUMS256.txt"
  awk -v platform="$boss_platform" -v arch="$boss_arch" '$2 ~ ("^node-v24[.][0-9.]+-" platform "-" arch "[.]tar[.]gz$") { print; exit }' "$boss_stage/SHASUMS256.txt" > "$boss_stage/node.sha256"
  test -s "$boss_stage/node.sha256"
  boss_archive=$(awk '{ print $2 }' "$boss_stage/node.sha256")
  boss_node_version=$(printf '%s' "$boss_archive" | cut -d- -f2)
  # Any previous runtime stays, for services already using it. An install that stopped
  # after this one was in place has it already.
  boss_release="$boss_tools/releases/node-$boss_node_version"
  if ! "$boss_release/bin/node" --version 2>/dev/null; then
    curl --fail --silent --show-error --location --connect-timeout 15 --max-time 300 "https://nodejs.org/dist/$boss_node_version/$boss_archive" -o "$boss_stage/$boss_archive"
    if [ "$boss_platform" = darwin ]; then
      (cd "$boss_stage" && shasum -a 256 --check node.sha256)
    else
      (cd "$boss_stage" && sha256sum --check node.sha256)
    fi
    mkdir -p "$boss_stage/node" "$boss_tools/releases"
    tar -xzf "$boss_stage/$boss_archive" --strip-components=1 -C "$boss_stage/node"
    "$boss_stage/node/bin/node" --version
    rm -rf -- "$boss_release"
    mv "$boss_stage/node" "$boss_release"
  fi
  boss_runtime="$boss_release"
fi
export PATH="$boss_runtime/bin:$boss_tools/bin:$HOME/.local/bin:$PATH"
cd "$boss_checkout"
"$boss_runtime/bin/node" scripts/install.mjs "$@"
