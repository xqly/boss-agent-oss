/** Pure helpers shared by browser and message surfaces. No filesystem reads. */
export function fileReference(raw: string, encoded = false): { path: string; line: number | null } | null {
  let path = raw.trim();
  if (!path || path.length > 16384 || /[\0\r\n]/.test(path)) return null;
  if (path.startsWith('file:///')) { try { const url = new URL(path); if (url.host) return null; path = decodeURIComponent(url.pathname) + url.hash; } catch { return null; } }
  let line: number | null = null;
  // `:42:3`, `:10-20` and `:15-36,42` all open at their first line.
  const suffix = /(?::(\d+)(?:[:,-]\d+)*|#L(\d+)(?:C\d+)?(?:-L?\d+)?)$/.exec(path);
  if (suffix) { line = Number(suffix[1] ?? suffix[2]); path = path.slice(0, suffix.index); }
  if (encoded && !raw.startsWith('file:///')) { try { path = decodeURIComponent(path); } catch { return null; } }
  if (/^[a-z][a-z\d+.-]*:/i.test(path)) return null;
  if (!path || !(path.startsWith('/') || path.startsWith('~/') || path.startsWith('./') || path.startsWith('../')
    || /[/\\]/.test(path) || /\.[a-z\d_-]+$/i.test(path) || /^(Dockerfile|Makefile)$/.test(path))) return null;
  if (path.startsWith('//') || /[<>"|*?]/.test(path)) return null;
  return { path, line: line && Number.isSafeInteger(line) ? line : null };
}

/**
 * A name without a directory is a file only with one of these extensions. Hosts
 * (`example.ai`, `mail.example.com`), events (`turn.started`) and properties
 * (`process.env`) end in other words.
 */
const FILE_EXTENSIONS = new Set([
  // Code and scripts
  'ts tsx mts cts js jsx mjs cjs vue svelte py ipynb rb go mod rs java kt kts gradle swift dart c h cc cpp hpp cs php lua scala',
  'sh bash zsh fish ps1 bat sql proto graphql prisma tf nix wasm',
  // Markup, data and settings
  'html htm css scss sass less xml svg md mdx rst txt tex csv tsv json jsonc json5 jsonl ndjson yaml yml toml ini cfg conf plist lock j2 tmpl ejs hbs',
  // Documents, mail, media and archives
  'pdf doc docx xls xlsx ppt pptx eml mbox ics vcf png jpg jpeg gif webp avif bmp ico heic tif tiff mp3 wav ogg opus m4a aac flac amr mp4 mov webm mkv',
  'zip tar gz tgz bz2 xz zst 7z rar jar whl deb rpm apk aab ipa dmg iso',
  // Logs, databases, certificates, patches and models
  'log db sqlite sqlite3 pem crt cer csr p12 pfx pub patch diff bak orig pt pth ckpt safetensors onnx gguf h5 npy npz pkl parquet',
].join(' ').split(' '));

/** A listed extension, a build file, or a dotfile such as `.env.local`, `.npmrc` or `.gitignore`. */
function fileName(name: string): boolean {
  if (/^(?:(?:Dockerfile|Makefile)(?:\.[\w-]+)?|\.env(?:\..+)?|\.[\w-]+(?:rc|ignore))$/i.test(name)) return true;
  const dot = name.lastIndexOf('.');
  return dot > 0 && FILE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * Inline code is a file only when it reads as a path or a file name: a slash
 * alone may name a branch, a dot a host or a property, and spaces a command.
 */
export function inlineFileReference(raw: string): ReturnType<typeof fileReference> {
  const text = raw.trim();
  const ref = fileReference(text);
  // Spaces make a command or a sentence; braces and an ellipsis make a pattern.
  if (!ref || /[\s{}…]/.test(text)) return null;
  const { path } = ref;
  if (text.startsWith('file:///') || /^(?:~|\.\.?)\//.test(path)) return ref;
  // An absolute path starts with its directory; `/btw` and `/compact` are commands.
  if (path.startsWith('/')) return /^\/[^/]+\/[^/]/.test(path) ? ref : null;
  const parts = path.split(/[/\\]/);
  const first = parts[0]!, name = parts[parts.length - 1]!;
  // `@` marks an address or a package (`name@example.ai`, `@scope/pkg/a.js`), and a host's pages are not on the Node.
  if (first.includes('@') || parts.length > 1 && /^[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}$/i.test(first) && !fileName(first)) return null;
  return fileName(name) || parts.length > 1 && /\.[a-z][a-z\d_-]*$/i.test(name) ? ref : null;
}

export function fileHash(node: string, path: string, line: number | null = null): string {
  return `#files=${encodeURIComponent(node)}&path=${encodeURIComponent(path)}${line ? `&line=${line}` : ''}`;
}
