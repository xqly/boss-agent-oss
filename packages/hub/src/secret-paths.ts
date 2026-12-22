/**
 * Files the Secretary never reads (ADR-0036): keys, tokens, credentials and the stores
 * that hold them, wherever they are. It judges a path by its folder and file names, so it
 * needs no Node's home folder, and the Secretary's reads check both the path asked for and
 * the real path the Node resolved, so a link to a secret is a secret.
 *
 * The Operator's own file browser is unchanged: this keeps what is read out of DeepSeek.
 */

/** Folder names below which everything is withheld. */
const SECRET_FOLDERS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.boss', '.password-store', 'channel-secrets', 'assistant-keys', '.dsh',
]);

/** Two-level folders, as `parent/child`. */
const SECRET_FOLDER_PAIRS = new Set(['.config/gcloud', '.config/gh', '.config/op']);

/** File names withheld wherever they are. */
const SECRET_FILES = new Set([
  '.netrc', '.git-credentials', '.npmrc', '.pypirc', '.pgpass', '.htpasswd', '.my.cnf',
  'hub-node.token', 'deepseek.key', 'hub-password', 'auth.json', '.credentials.json', 'credentials.json',
]);

const SECRET_PATTERNS: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|secret|token)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^credentials(?:\..+)?$/i,
  /^.*secrets?\.(?:json|ya?ml|toml|env)$/i,
  // Databases hold whatever was written into them, sign-ins included.
  /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i,
];

export function isSecretPath(path: string): boolean {
  const parts = path.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.');
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (SECRET_FOLDERS.has(part)) return true;
    if (index > 0 && SECRET_FOLDER_PAIRS.has(`${parts[index - 1]}/${part}`)) return true;
  }
  const name = parts.at(-1);
  if (!name) return false;
  return SECRET_FILES.has(name) || SECRET_PATTERNS.some((pattern) => pattern.test(name));
}
