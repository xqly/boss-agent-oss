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
self.onmessage = async ({ data }) => {
  try {
    if (typeof data.text !== 'string' || data.text.length > 1024 * 1024 || !Object.hasOwn(dependencies, data.language)) throw new Error();
    for (const language of ['core', ...dependencies[data.language]]) await import(`/prism/${language}.js`);
    const tokens = globalThis.Prism.tokenize(data.text, globalThis.Prism.languages[data.language]);
    self.postMessage({ tokens });
  } catch { self.postMessage({ tokens: null }); }
};
