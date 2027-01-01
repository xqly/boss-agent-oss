/**
 * The headers every Hub response carries, and the one document that differs.
 *
 * The page is the only thing that runs script here, and it renders text an agent
 * chose. Nothing inline, nothing from elsewhere; it frames only the Hub's own Shell
 * document, and nothing frames it.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; worker-src 'self'; connect-src 'self'; frame-src 'self'; manifest-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * The Shell document (ADR-0024): xterm.js fills `<style>` elements by text, which only
 * an inline-style allowance lets through, so it alone allows them. It draws a terminal
 * and nothing else: it holds no words, connects nowhere and loads no image, only the
 * Hub's own font of lines and marks (ADR-0058), and only the Hub's own page may frame it.
 */
export const SHELL_DOCUMENT_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'none'; connect-src 'none'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'X-Frame-Options': 'SAMEORIGIN',
};
