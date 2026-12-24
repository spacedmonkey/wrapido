#!/usr/bin/env node
/**
 * SessionStart hook: when CodeGraph isn't set up for this clone or machine,
 * tell Claude to point the user at the one command that fixes it. Silent when
 * everything is in place. Read-only, and fails open (always exits 0).
 */

/**
 * External dependencies
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();

/**
 * Whether a global `codegraph` CLI is on PATH.
 * @return {boolean} True when `codegraph version` runs.
 */
function hasGlobalCli() {
	const result = spawnSync( 'codegraph', [ 'version' ], {
		stdio: 'ignore',
		timeout: 5000,
		shell: process.platform === 'win32',
	} );
	return ! result.error && result.status === 0;
}

try {
	const problems = [];
	if ( ! hasGlobalCli() ) {
		problems.push(
			'the CodeGraph CLI/MCP server is not set up on this machine (fix: `npm run setup:ai`, once per machine, then restart Claude Code)'
		);
	}
	if ( ! existsSync( join( root, '.codegraph', 'codegraph.db' ) ) ) {
		problems.push(
			"this clone has no CodeGraph index (fix: `npm install`, which builds it, or `npm run setup:ai`)"
		);
	}
	if ( problems.length > 0 ) {
		process.stdout.write(
			JSON.stringify( {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: `CodeGraph (optional code-graph MCP for this repo): ${ problems.join(
						'; '
					) }. Mention this to the user once, briefly; until then use normal file search.`,
				},
			} )
		);
	}
} catch {
	// Fail open: no reminder.
}
