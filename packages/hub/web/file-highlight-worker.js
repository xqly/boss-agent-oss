// Tokenize in an isolated worker; the page builds text and span nodes itself.
globalThis.Prism = { manual: true, disableWorkerMessageHandler: true };
await import('/prism/core.js');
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
    for (const language of dependencies[data.language]) await import(`/prism/${language}.js`);
    const tokens = globalThis.Prism.tokenize(data.text, globalThis.Prism.languages[data.language]);
    self.postMessage({ tokens });
  } catch { self.postMessage({ tokens: null }); }
};
