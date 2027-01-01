/**
 * The Shell document's entry point: xterm.js handed to the bridge, which holds everything
 * else so that it can be tested without a browser.
 */
import { Terminal } from './xterm.js';
import { startShellFrame } from './shell-bridge.js';

startShellFrame({ window, document, Terminal });
