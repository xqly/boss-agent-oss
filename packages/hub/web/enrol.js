/** One word of a shell command, whatever is in it. */
const quote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;

/** Saves the badge in the Leader's home, `~/.boss`. */
export function saveNodeToken(token) {
  return `mkdir -p "$HOME/.boss" && (umask 077 && printf '%s\\n' ${quote(token)} > "$HOME/.boss/hub-node.token" && chmod 600 "$HOME/.boss/hub-node.token")`;
}

export function canInstallFromHub(origin) {
  const url = new URL(origin);
  return url.protocol === 'https:' && !/^(localhost|127\.[\d.]+|\[::1\])$/i.test(url.hostname);
}

/** Makes a computer a Leader: HQ's own install script, in the page's language. It asks for the badge itself (ADR-0055). */
export function installLeaderCommand(origin, language) {
  const url = `${origin}/${language}/install.sh`;
  return `curl -fsSL ${/^[\w.:/-]+$/.test(url) ? url : quote(url)} | bash`;
}
