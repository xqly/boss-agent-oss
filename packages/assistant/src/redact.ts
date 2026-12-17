/**
 * Masks what looks like a secret in text the Secretary is about to read (ADR-0036):
 * Boss Agent's own badges and sign-in tokens, private keys, the common API key shapes,
 * credentials in URLs, and values named as secrets. It runs over every tool result and
 * every event before the model sees it, and before either is stored, so what it masks
 * never leaves HQ for DeepSeek and never lands in hub.db.
 *
 * It is a heuristic, a second line behind never reading secret files at all: a secret
 * in a shape it does not know passes.
 */

export const MASK = '••••••';

const BLOCKS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
];

const TOKENS: RegExp[] = [
  // Boss Agent's Node badges and sign-in tokens.
  /\bba[lu]_[A-Za-z0-9_-]{20,}/g,
  // OpenAI, Anthropic and DeepSeek style keys.
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // A chat bot's credential: digits, a colon and 35 characters.
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
  // A JSON Web Token.
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

/** `Bearer <token>` keeps its word; `scheme://user:password@` keeps all but the password. */
const PREFIXED: Array<[RegExp, string]> = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, `$1${MASK}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${MASK}@`],
];

const SECRET_NAME = '(?:secret|token|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential)';
/** `NAME=value` and `NAME: value`, where the name says it is a secret. */
const ASSIGNED = new RegExp(`\\b([A-Za-z0-9_.-]*${SECRET_NAME}[A-Za-z0-9_.-]*)(\\s*[=:]\\s*)(["']?)([^\\s"',;]{4,})\\3`, 'gi');
/** `"name": "value"` in JSON, where the name says it is a secret. */
const QUOTED = new RegExp(`("[A-Za-z0-9_.-]*${SECRET_NAME}[A-Za-z0-9_.-]*"\\s*:\\s*")([^"\\\\]{4,})(")`, 'gi');

export function redact(text: string): string {
  let out = text;
  for (const pattern of BLOCKS) out = out.replace(pattern, MASK);
  for (const pattern of TOKENS) out = out.replace(pattern, MASK);
  for (const [pattern, replacement] of PREFIXED) out = out.replace(pattern, replacement);
  out = out.replace(QUOTED, (_match, head: string, _value: string, tail: string) => `${head}${MASK}${tail}`);
  out = out.replace(ASSIGNED, (match, name: string, sep: string, quote: string, value: string) => {
    // A value already masked, a number of tokens, or a flag is left as it is.
    if (value === MASK || /^(?:true|false|null|\d+)$/i.test(value)) return match;
    return `${name}${sep}${quote}${MASK}${quote}`;
  });
  return out;
}
