/** Shell data is always quoted, including translated messages and Hub addresses. */
const quote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;

/** Saves the badge in the Leader's home, `~/.boss`. */
export function saveNodeToken(token) {
  return `mkdir -p "$HOME/.boss" && (umask 077 && printf '%s\\n' ${quote(token)} > "$HOME/.boss/hub-node.token" && chmod 600 "$HOME/.boss/hub-node.token")`;
}

export function canInstallFromHub(origin) {
  const url = new URL(origin);
  return url.protocol === 'https:' && !/^(localhost|127\.[\d.]+|\[::1\])$/i.test(url.hostname);
}

/** A single paste on a fresh Debian/Ubuntu host; no GitHub credential is needed. */
export function installNodeCommand(hub, token, t) {
  const message = (key) => quote(t(`web.manage.install.${key}`));
  return `bash <<'NODE_INSTALL'
set -euo pipefail
set +x
umask 077
boss_hub=${quote(hub)}
boss_token=${quote(token)}
boss_repo="$HOME/.local/share/boss-agent"
boss_runtime="$HOME/.local/share/boss-node"
boss_config="$HOME/.boss/config.json"
boss_token_path="$HOME/.boss/hub-node.token"
boss_error=${message('failed')}
boss_stage=''
trap 'printf "%s\\n" "$boss_error" >&2' ERR
trap '[ -z "$boss_stage" ] || rm -rf -- "$boss_stage"' EXIT
if [ "$(uname -s)" != Linux ] || ! command -v apt-get >/dev/null 2>&1; then
  printf '%s\\n' ${message('unsupported')} >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64) boss_arch=x64 ;;
  aarch64|arm64) boss_arch=arm64 ;;
  *) printf '%s\\n' ${message('unsupported')} >&2; exit 1 ;;
esac
if command -v boss >/dev/null 2>&1; then
  printf '%s\\n' ${message('existing')} >&2
  exit 1
fi
for boss_existing in "$boss_config" "$boss_token_path" "$boss_repo" "$HOME/.local/bin/boss" "$HOME/.config/systemd/user/boss-leader.service"; do
  if [ -e "$boss_existing" ] || [ -L "$boss_existing" ]; then
    printf '%s\\n' ${message('existing')} >&2
    exit 1
  fi
done
unset BOSS_HOME BOSS_CONFIG BOSS_HUB_TOKEN
boss_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}
printf '%s\\n' ${message('dependencies')}
boss_root apt-get update
boss_root apt-get install -y --no-install-recommends ca-certificates curl git tar gzip python3 build-essential pkg-config libevent-dev libncurses-dev dbus-user-session tmux util-linux ncurses-bin
systemctl show --property=Version --value >/dev/null
mkdir -p "$boss_repo/.tmp" "$HOME/.local/bin"
boss_stage=$(mktemp -d "$boss_repo/.tmp/install.XXXXXX")
printf 'Authorization: Bearer %s\\n' "$boss_token" > "$boss_stage/auth.header"
unset boss_token
curl --fail --silent --show-error --connect-timeout 15 --max-time 180 --header "@$boss_stage/auth.header" "$boss_hub/node/v1/install.bundle" -o "$boss_stage/source.bundle"
cd "$boss_repo"
git init --quiet
git fetch --quiet "$boss_stage/source.bundle" HEAD
git switch --quiet -c main FETCH_HEAD
git remote add origin https://github.com/xqly/boss-agent-oss.git
git update-ref refs/remotes/origin/main HEAD
git branch --set-upstream-to=origin/main main
git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
printf '%s\\n' ${message('runtime')}
if [ ! -e "$boss_runtime" ]; then
  curl --fail --silent --show-error --location --connect-timeout 15 --max-time 60 https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$boss_stage/SHASUMS256.txt"
  awk -v arch="$boss_arch" '$2 ~ ("^node-v24[.][0-9.]+-linux-" arch "[.]tar[.]gz$") { print; exit }' "$boss_stage/SHASUMS256.txt" > "$boss_stage/node.sha256"
  test -s "$boss_stage/node.sha256"
  boss_archive=$(awk '{ print $2 }' "$boss_stage/node.sha256")
  boss_node_version=$(printf '%s' "$boss_archive" | cut -d- -f2)
  curl --fail --silent --show-error --location --connect-timeout 15 --max-time 300 "https://nodejs.org/dist/$boss_node_version/$boss_archive" -o "$boss_stage/$boss_archive"
  (cd "$boss_stage" && sha256sum --check node.sha256)
  mkdir -p "$boss_runtime"
  tar -xzf "$boss_stage/$boss_archive" --strip-components=1 -C "$boss_runtime"
fi
export PATH="$HOME/.local/share/boss-tools/bin:$boss_runtime/bin:$HOME/.local/bin:$PATH"
node -e 'if (Number(process.versions.node.split(".")[0]) < 24) process.exit(1)'
npm install --global --prefix "$boss_runtime" pnpm@9
node scripts/dependencies.mjs --node
printf '%s\\n' ${message('building')}
pnpm install --frozen-lockfile --prod=false
pnpm build
chmod u+x packages/cli/dist/main.js
ln -s "$boss_repo/packages/cli/dist/main.js" "$HOME/.local/bin/boss"
for boss_profile in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login"; do
  if [ -e "$boss_profile" ] || [ "$boss_profile" = "$HOME/.profile" ] || [ "$boss_profile" = "$HOME/.bashrc" ]; then
    if ! grep -Fq '.local/share/boss-node/bin' "$boss_profile" 2>/dev/null; then
      printf '\\n%s\\n' 'export PATH="$HOME/.local/share/boss-node/bin:$HOME/.local/bin:$PATH"' >> "$boss_profile"
    fi
  fi
done
mkdir -p "$HOME/.boss" "$HOME/projects"
chmod 700 "$HOME/.boss"
boss init --hq "$boss_hub" --cwd "$HOME/projects"
sed 's/^Authorization: Bearer //' "$boss_stage/auth.header" > "$boss_token_path"
chmod 600 "$boss_token_path"
boss service --install
boss_user=$(id -un)
boss_uid=$(id -u)
boss_root loginctl enable-linger "$boss_user"
boss_root systemctl start "user@$boss_uid.service"
export XDG_RUNTIME_DIR="/run/user/$boss_uid"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
systemctl --user daemon-reload
systemctl --user enable --now boss-desk boss-leader
node scripts/install.mjs --integrate --role node
systemctl --user is-active --quiet boss-leader
systemctl --user is-enabled --quiet boss-leader
test "$(loginctl show-user "$boss_user" --property=Linger --value)" = yes
printf '%s\\n' ${message('waiting')}
node --input-type=module <<'NODE_VERIFY'
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { collectStatus } from './packages/cli/dist/status.js';
const config = JSON.parse(readFileSync(process.env.HOME + '/.boss/config.json', 'utf8'));
const token = readFileSync(config.hub.tokenPath, 'utf8').trim();
const deadline = Date.now() + 60_000;
let online = false;
while (Date.now() < deadline) {
  try {
    const response = await fetch(config.hub.url.replace(/\\/$/, '') + '/node/v1/whoami', {
      headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5_000),
    });
    const status = await collectStatus();
    const { loadConfig } = await import('./packages/daemon/dist/index.js');
    const { shellsCheck } = await import('./packages/cli/dist/doctor.js');
    if (response.ok && (await response.json()).online === true && status.daemonRunning && status.runtimeRunning && status.runtimePinned && (await shellsCheck(loadConfig())).status === 'ok') {
      online = true;
      break;
    }
  } catch {}
  await setTimeout(1_000);
}
if (!online) {
  console.error(${JSON.stringify(t('web.manage.install.offline'))});
  process.exit(1);
}
NODE_VERIFY
test "$(systemctl --user show boss-leader --property=NRestarts --value)" = 0
cd "$HOME"
boss version
bash -lc 'boss version'
printf '%s\\n' ${message('online')}
NODE_INSTALL`;
}
