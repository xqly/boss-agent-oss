// Tokenize in an isolated worker; the page builds text and span nodes itself.
// The page posts as soon as it starts the worker, and the browser delivers that message as soon as
// this module first awaits: the handler is set before anything is awaited, or the message is lost.
globalThis.Prism = { manual: true, disableWorkerMessageHandler: true };
const dependencies = {
  markup: ['markup'], css: ['css'], javascript: ['clike', 'javascript'], typescript: ['clike', 'javascript', 'typescript'],
  jsx: ['markup', 'clike', 'javascript', 'jsx'], tsx: ['markup', 'clike', 'javascript', 'jsx', 'typescript', 'tsx'],
  python: ['python'], go: ['clike', 'go'], rust: ['rust'], c: ['clike', 'c'], cpp: ['clike', 'c', 'cpp'], java: ['clike', 'java'],
  bash: ['bash'], json: ['json'], yaml: ['yaml'], sql: ['sql'], markdown: ['markup', 'markdown'], toml: ['toml'], ini: ['ini'],
  docker: ['bash', 'docker'], makefile: ['makefile'],
};
/**
 * The colour of each of Prism's classes, in app.css's five tones. Where a token has two,
 * the later tone wins, as the later rule does there; punctuation and operators keep the
 * text's own colour, even inside a coloured token.
 */
const TONES = [
  ['comment', ['comment', 'prolog', 'doctype']],
  ['keyword', ['keyword', 'boolean', 'tag']],
  ['string', ['string', 'attr-value']],
  ['number', ['number', 'function', 'class-name']],
  [null, ['operator', 'punctuation']],
  ['property', ['property', 'attr-name', 'selector']],
];
const tones = TONES.map(([name]) => name).filter(Boolean);
const toneOf = new Map(TONES.flatMap(([name, classes]) => classes.map((type) => [type, name ? tones.indexOf(name) + 1 : 0])));
const rank = new Map(TONES.flatMap(([, classes], at) => classes.map((type) => [type, at])));
/**
 * Prism's tokens as runs of the text, each in one tone: the page copies no tree of
 * objects, and spans only what is coloured. `runs` holds each run's length and then its
 * tone, 0 for the text's own colour, else `tones[tone - 1]`. A token takes its own tone,
 * else the one around it.
 */
function runsOf(tokens) {
  let runs = new Uint32Array(4096);
  let length = 0;
  const add = (size, tone) => {
    if (!size) return;
    if (length && runs[length - 1] === tone) { runs[length - 2] += size; return; }
    if (length + 2 > runs.length) { const grown = new Uint32Array(runs.length * 2); grown.set(runs); runs = grown; }
    runs[length++] = size;
    runs[length++] = tone;
  };
  const walk = (value, tone, depth) => {
    if (typeof value === 'string') add(value.length, tone);
    else if (Array.isArray(value)) for (const part of value) walk(part, tone, depth);
    else {
      if (depth >= 64) throw new Error();
      let own = null;
      for (const type of [value.type, ...[value.alias].flat()]) if (toneOf.has(type) && (own === null || rank.get(type) >= rank.get(own))) own = type;
      walk(value.content, own === null ? tone : toneOf.get(own), depth + 1);
    }
  };
  walk(tokens, 0, 0);
  return { tones, runs: runs.slice(0, length) };
}
self.onmessage = async ({ data }) => {
  try {
    if (typeof data.text !== 'string' || data.text.length > 1024 * 1024 || !Object.hasOwn(dependencies, data.language)) throw new Error();
    for (const language of ['core', ...dependencies[data.language]]) await import(`./prism/${language}.js`);
    const colours = runsOf(globalThis.Prism.tokenize(data.text, globalThis.Prism.languages[data.language]));
    self.postMessage(colours, [colours.runs.buffer]);
  } catch { self.postMessage({ runs: null }); }
};
