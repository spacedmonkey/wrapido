/**
 * Vitest `setupFiles` entry, run before each test file: this suite may itself
 * run inside an AI agent's shell (e.g. Claude Code sets `AI_AGENT`/
 * `CLAUDECODE`), which would otherwise make `agentMode()` default to true
 * everywhere. Scrub every marker so tests opt into agent mode explicitly.
 */
for ( const name of [
	'WRAPIDO_AGENT',
	'AI_AGENT',
	'CLAUDECODE',
	'CODEX_CI',
	'CODEX_SANDBOX',
	'CODEX_THREAD_ID',
	'COPILOT_AGENT',
	'COPILOT_ALLOW_ALL',
	'CLINE_ACTIVE',
	'CURSOR_AGENT',
] ) {
	delete process.env[ name ];
}

// The CLI loads `ora` before any command that can show a spinner or a
// human-mode notice (see `loadSpinnerLibrary`); do the same for unit tests
// that call those helpers directly. A test that re-imports `ui.ts` after
// `vi.resetModules()` gets a copy without `ora` loaded (ui.test.ts relies on
// that to test the unloaded state).
await ( await import( '../../src/ui.js' ) ).loadSpinnerLibrary();
