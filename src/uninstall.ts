// VS Code runs this once, after the extension is uninstalled and VS Code has restarted.
// It only takes links away. Sign-ins, settings and chats are never deleted here.
import { Core } from './core';

try { new Core(undefined, process.env.CLAUDE_CONFIG_DIR).detachAll(); } catch { /* nothing useful to do */ }
