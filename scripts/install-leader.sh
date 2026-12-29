#!/usr/bin/env bash
# Makes this computer a Leader (ADR-0055). It asks for the Leader's badge, fetches HQ's
# version of the program and hands over to that program's own scripts/install.sh.
#
# HQ sends this file, so this is all there is to run:
#   curl -fsSL https://hub.example.com/install.sh | bash
# A copy from the repository does the same, and asks for HQ's address first.
set -euo pipefail
umask 077
unset BOSS_HOME BOSS_CONFIG BOSS_HUB_TOKEN

# HQ writes the lines between these two marks as it sends the file: its own address, the
# language asked for, and that catalog's `setup.leader`. These are en.json's.
# words: begin
boss_hub=''
boss_language=''
say_unsupported='This needs Ubuntu or Debian with systemd, on x64 or ARM64.'
say_terminal='Run this in a terminal: it asks for this Leader'"'"'s badge.'
say_hub='HQ'"'"'s address, such as https://hub.example.com:'
say_found='Boss Agent is already on this computer:'
say_overwrite='Overwriting replaces the program, HQ'"'"'s address and the badge. Tasks, Projects and other settings stay.'
say_confirm='Overwrite? [y/N]'
say_kept='Nothing was changed.'
say_badge='This Leader'"'"'s badge (not shown as you paste it):'
say_badgeSaved='This Leader'"'"'s badge (Enter keeps the saved one, {node}):'
say_badgeWrong='HQ does not know that badge. Copy it again, or press New badge in Leader management.'
say_badgeInUse='{node} is online on another computer. Each computer needs a badge of its own.'
say_unreachable='No answer from {hub}. Check the address and this computer'"'"'s network.'
say_start='Installing {node}. This takes a few minutes, and sudo may ask for your password.'
say_backedUp='The old configuration and badge are kept in {path}'
say_changes='Changes made in {path} are kept in {where}'
say_failed='Setup stopped; the error is above. Run the same command again to go on.'
say_online='{node} is online.'
# words: end

home="$HOME/.boss"
service="$HOME/.config/systemd/user/boss-leader.service"
stamp=$(date +%Y%m%d-%H%M%S)
backup="$home/backup/$stamp"
repo='' stage='' started='' leader='' online='' answer=''

# A message, with each {NAME} given after it as NAME VALUE filled in.
fill() {
  local text=$1
  shift
  while [ $# -gt 0 ]; do
    text=${text//"{$1}"/"$2"}
    shift 2
  done
  printf '%s' "$text"
}

say() {
  fill "$@"
  printf '\n'
}

stop() {
  say "$@" >&2
  exit 1
}

# Standard input may be this very script, so questions go to the terminal itself.
ask() {
  printf '%s ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty
}

# `read` asks by itself here: it stops showing what is typed before it does.
ask_hidden() {
  IFS= read -rsp "$1 " answer </dev/tty 2>/dev/tty
  printf '\n' >/dev/tty
}

as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}

# GET one of HQ's paths with a badge, which no command line ever shows.
from_hq() {
  local path=$1 badge=$2
  shift 2
  curl --silent --show-error --connect-timeout 15 --header @<(printf 'Authorization: Bearer %s\n' "$badge") "$@" "$boss_hub$path"
}

# Sets `leader` to the name a badge is for, and `online` if it is connected now. Returns 1
# when HQ does not know the badge, and 2 when there is no answer from HQ.
whose() {
  local reply
  leader='' online=''
  [[ $1 =~ ^bal_[A-Za-z0-9_-]+$ ]] || return 1
  reply=$(from_hq /node/v1/whoami "$1" --max-time 30 --write-out '\n%{http_code}') || return 2
  case "$reply" in
    *$'\n'200) ;;
    *$'\n'40[13]) return 1 ;;
    *) return 2 ;;
  esac
  leader=$(sed -n 's/.*"node":"\([^"]*\)".*/\1/p' <<<"$reply")
  [ -n "$leader" ] || return 2
  if [[ $reply == *'"online":true'* ]]; then online=yes; fi
}

is_supported() {
  case "$(uname -s)-$(uname -m)" in Linux-x86_64 | Linux-aarch64 | Linux-arm64) ;; *) return 1 ;; esac
  command -v apt-get >/dev/null 2>&1 && systemctl show --property=Version >/dev/null 2>&1
}

is_running() {
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user is-active --quiet boss-leader 2>/dev/null
}

# Says where what was changed in `repo` is now.
kept_in() {
  say "$say_changes" path "$repo" where "$1"
}

# Commits that HQ's version, `new`, does not have get a branch before their own REF moves.
keep_commits() {
  git -C "$repo" rev-parse --quiet --verify "$1" >/dev/null || return 0
  ! git -C "$repo" merge-base --is-ancestor "$1" "$new" || return 0
  git -C "$repo" branch --no-track "$2" "$1"
  kept_in "git branch $2"
}

# Puts HQ's version of the program in `repo`, and loses nothing that was changed there.
fetch_program() {
  local badge=$1 kept="before-install-$stamp" new
  # Fetched before anything here changes: without it, everything is as it was.
  mkdir -p "${repo%/*}"
  stage=$(mktemp -d "$repo.XXXXXX")
  from_hq /node/v1/install.bundle "$badge" --fail --max-time 300 --output "$stage/source.bundle"
  if [ -n "$(ls -A "$repo" 2>/dev/null)" ] && [ ! -e "$repo/.git" ]; then
    mv "$repo" "$repo.$stamp"
    kept_in "$repo.$stamp"
  fi
  mkdir -p "$repo"
  # A home folder can be a Git repository itself: never take that one for the program's.
  export GIT_CEILING_DIRECTORIES=${repo%/*}
  git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || git -C "$repo" init --quiet
  git -C "$repo" fetch --quiet "$stage/source.bundle" HEAD
  new=$(git -C "$repo" rev-parse FETCH_HEAD)
  if git -C "$repo" rev-parse --quiet --verify HEAD >/dev/null && [ -n "$(git -C "$repo" status --porcelain)" ]; then
    git -C "$repo" -c user.name='Boss Agent' -c user.email=boss-agent@localhost stash push --quiet --include-untracked --message "$kept"
    kept_in "git stash ($kept)"
  fi
  keep_commits refs/heads/main "$kept"
  git -C "$repo" symbolic-ref --quiet HEAD >/dev/null || keep_commits HEAD "$kept-detached"
  git -C "$repo" checkout --quiet --force -B main "$new"
  git -C "$repo" remote get-url origin >/dev/null 2>&1 || git -C "$repo" remote add origin https://github.com/xqly/boss-agent-oss.git
  if ! git -C "$repo" rev-parse --quiet --verify refs/remotes/origin/main >/dev/null; then
    git -C "$repo" update-ref refs/remotes/origin/main "$new"
    git -C "$repo" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
    git -C "$repo" branch --quiet --set-upstream-to=origin/main main
  fi
}

# Copies what is about to be replaced to `backup`. A service that cannot start this
# program, as in files that came from another computer, is moved there: the installer
# writes a new one only where there is none.
back_up() {
  local file word stale
  for file in "$home/config.json" "$home/hub-node.token"; do
    [ -f "$file" ] || continue
    mkdir -p "$backup"
    cp -p "$file" "$backup/"
  done
  for file in "$service" "$HOME"/.config/systemd/user/boss-{desk,terminal}.service; do
    [ -f "$file" ] || continue
    stale=''
    for word in $(sed -n 's/^ExecStart=//p' "$file" | tr -d '"'); do
      case "$word" in /*) [ -e "$word" ] || stale=yes ;; esac
    done
    [ "$file" != "$service" ] || grep -qF "$repo/packages/cli/dist/main.js" "$file" || stale=yes
    [ -n "$stale" ] || continue
    mkdir -p "$backup"
    mv "$file" "$backup/"
  done
  [ ! -d "$backup" ] || say "$say_backedUp" path "$backup"
}

finish() {
  local code=$?
  [ -z "$stage" ] || rm -rf -- "$stage"
  if [ "$code" -ne 0 ] && [ -n "$started" ]; then
    printf '\n' >&2
    say "$say_failed" >&2
  fi
}

# Everything runs from here, so a download that was cut short runs nothing.
main() {
  local found=() file saved='' saved_leader='' badge='' code
  is_supported || stop "$say_unsupported"
  { : >/dev/tty; } 2>/dev/null || stop "$say_terminal"

  # An older install put its checkout where it liked: the service says where.
  repo=$(sed -n 's|^ExecStart=.*[ "]\(/[^ "]*\)/packages/cli/dist/main\.js.*|\1|p' "$service" 2>/dev/null | head -n 1) || true
  if [ -z "$repo" ] || [ ! -d "$repo" ]; then repo="$HOME/.local/share/boss-agent"; fi
  [ -z "$(ls -A "$repo" 2>/dev/null)" ] || found+=("$repo")
  for file in "$home/config.json" "$home/hub-node.token" "$service"; do
    if [ -e "$file" ] || [ -L "$file" ]; then found+=("$file"); fi
  done
  if [ "${#found[@]}" -gt 0 ]; then
    say "$say_found"
    printf '  %s\n' "${found[@]}"
    say "$say_overwrite"
    ask "$say_confirm"
    case "$answer" in
      [yY] | [yY][eE][sS]) ;;
      *) say "$say_kept" && exit 0 ;;
    esac
  fi

  # The badge goes to this address, so it has to be HTTPS, or this computer itself.
  boss_hub=${1:-$boss_hub}
  until [[ $boss_hub =~ ^https://[^/]+/?$ || $boss_hub =~ ^http://(localhost|127\.[0-9.]+|\[::1\])(:[0-9]+)?/?$ ]]; do
    ask "$say_hub"
    boss_hub=${answer//[[:space:]]/}
  done
  boss_hub=${boss_hub%/}

  # The badge saved here is offered again, unless another computer works under it.
  if [ -s "$home/hub-node.token" ]; then
    saved=$(tr -d '[:space:]' <"$home/hub-node.token")
    if whose "$saved" 2>/dev/null && { [ -z "$online" ] || is_running; }; then saved_leader=$leader; fi
  fi
  while [ -z "$badge" ]; do
    if [ -n "$saved_leader" ]; then
      ask_hidden "$(fill "$say_badgeSaved" node "$saved_leader")"
      badge=${answer//[[:space:]]/}
      badge=${badge:-$saved}
    else
      ask_hidden "$say_badge"
      badge=${answer//[[:space:]]/}
      [ -n "$badge" ] || continue
    fi
    code=0
    whose "$badge" || code=$?
    if [ "$code" -eq 2 ]; then
      stop "$say_unreachable" hub "$boss_hub"
    elif [ "$code" -eq 1 ]; then
      say "$say_badgeWrong" >&2
      badge=''
    elif [ -n "$online" ] && ! { [ "$badge" = "$saved" ] && is_running; }; then
      say "$say_badgeInUse" node "$leader" >&2
      badge=''
    fi
  done

  say "$say_start" node "$leader"
  started=yes
  trap finish EXIT
  if ! command -v git >/dev/null 2>&1; then
    as_root apt-get update
    as_root env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get install -y --no-install-recommends ca-certificates git
  fi
  fetch_program "$badge"
  back_up
  mkdir -p "$home"
  chmod 700 "$home"
  printf '%s\n' "$badge" >"$home/hub-node.token.new"
  mv -f "$home/hub-node.token.new" "$home/hub-node.token"
  BOSS_SETUP_LANGUAGE="$boss_language" bash "$repo/scripts/install.sh" --role node --hub-url "$boss_hub" --token-path "$home/hub-node.token" </dev/tty
  printf '\n'
  say "$say_online" node "$leader"
}

main "$@"
