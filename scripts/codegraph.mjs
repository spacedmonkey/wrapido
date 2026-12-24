/**
 * Automates CodeGraph (https://github.com/colbymchenry/codegraph) setup for
 * contributors, so AI agents (Claude Code, GitHub Copilot, ...) can query a
 * local code graph of this repo instead of grepping file by file.
 *
 * - `index` runs from npm's `prepare` on every local `npm install`/`npm ci`.
 *   It builds (or syncs) this clone's `.codegraph/` index with the pinned
 *   devDependency and never fails the install. It does nothing in CI.
 * - `setup` (`npm run setup:ai`) runs once per machine. It installs the
 *   pinned CLI globally (agents launch the bare `codegraph` command), turns
 *   telemetry off, wires the MCP server into the agents, then runs `index`.
 *
 * The graph database itself is never committed: `.codegraph/.gitignore`
 * keeps it local, since it is a binary, per-machine, per-version file that
 * rebuilds in seconds.
 *
 * Usage: node scripts/codegraph.mjs index|setup
 *        CODEGRAPH_TARGETS=auto npm run setup:ai   # other agents
 */

/**
 * External dependencies
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath( new URL( '..', import.meta.url ) );
const PACKAGE = '@colbymchenry/codegraph';
const DEFAULT_TARGETS = 'claude,copilot-cli,copilot-jetbrains';
const isWindows = process.platform === 'win32';
/** Spawn timeouts (ms), so a hung CLI can never hang `npm install`. */
const INDEX_TIMEOUT = 180_000;
const QUICK_TIMEOUT = 30_000;
const localShim = join(
	root,
	'node_modules',
	...PACKAGE.split( '/' ),
	'npm-shim.js'
);

/**
 * Writes a prefixed line to stdout.
 * @param {string} message Text to print.
 */
function log( message ) {
	process.stdout.write( `codegraph: ${ message }\n` );
}

/**
 * Writes a prefixed line to stderr.
 * @param {string} message Text to print.
 */
function warn( message ) {
	process.stderr.write( `codegraph: ${ message }\n` );
}

/**
 * The CodeGraph version pinned in package.json's devDependencies.
 * @return {string} An exact semver version, e.g. `1.6.7`.
 */
function pinnedVersion() {
	const pkg = JSON.parse(
		readFileSync( join( root, 'package.json' ), 'utf8' )
	);
	return pkg.devDependencies[ PACKAGE ].replace( /^[^\d]*/, '' );
}

/**
 * The environment for a child process: telemetry off and, for global
 * commands, PATH without npm's `node_modules/.bin` entries (npm scripts
 * prepend them, which would otherwise shadow the global `codegraph`).
 * @param {boolean} globalOnly          Strip `node_modules/.bin` from PATH.
 * @param {boolean} [telemetryEnv=true] Set `CODEGRAPH_TELEMETRY=0`.
 * @return {NodeJS.ProcessEnv} The child environment.
 */
function childEnv( globalOnly, telemetryEnv = true ) {
	const env = { ...process.env };
	if ( telemetryEnv ) {
		env.CODEGRAPH_TELEMETRY = '0';
	}
	if ( globalOnly ) {
		// Windows env keys are case-insensitive but may appear as both `Path`
		// and `PATH` in a copied object, so filter every spelling.
		for ( const key of Object.keys( env ) ) {
			if ( key.toUpperCase() === 'PATH' ) {
				env[ key ] = ( env[ key ] ?? '' )
					.split( delimiter )
					.filter(
						( dir ) => ! dir.includes( `node_modules${ sep }.bin` )
					)
					.join( delimiter );
			}
		}
	}
	return env;
}

/**
 * Runs the project-local (pinned) CodeGraph CLI.
 * @param {string[]} args    CLI arguments.
 * @param {boolean}  [quiet] Capture output instead of inheriting it.
 * @return {import('node:child_process').SpawnSyncReturns<string>} The result.
 */
function runLocal( args, quiet = false ) {
	return spawnSync( process.execPath, [ localShim, ...args ], {
		cwd: root,
		timeout: INDEX_TIMEOUT,
		env: childEnv( false ),
		encoding: 'utf8',
		stdio: quiet ? 'pipe' : 'inherit',
	} );
}

/**
 * Runs a command resolved from the global PATH (not `node_modules/.bin`).
 * @param {string}   command             Executable name, e.g. `codegraph` or `npm`.
 * @param {string[]} args                Arguments.
 * @param {boolean}  [quiet]             Capture output instead of inheriting it.
 * @param {boolean}  [telemetryEnv=true] Set `CODEGRAPH_TELEMETRY=0`.
 * @param {number}   [timeout]           Kill the process after this many ms (none by default).
 * @return {import('node:child_process').SpawnSyncReturns<string>} The result.
 */
function runGlobal(
	command,
	args,
	quiet = false,
	telemetryEnv = true,
	timeout = undefined
) {
	return spawnSync( command, args, {
		cwd: root,
		timeout,
		env: childEnv( true, telemetryEnv ),
		encoding: 'utf8',
		stdio: quiet ? 'pipe' : 'inherit',
		// Global npm bins are `.cmd` files on Windows, which need a shell.
		shell: isWindows,
	} );
}

/**
 * The version of the global `codegraph` on PATH.
 * @return {string|undefined} Its semver version, or undefined when not installed.
 */
function globalVersion() {
	const result = runGlobal(
		'codegraph',
		[ 'version' ],
		true,
		true,
		QUICK_TIMEOUT
	);
	if ( result.error || result.status !== 0 ) {
		return undefined;
	}
	return /\d+\.\d+\.\d+/.exec( result.stdout )?.[ 0 ];
}

/**
 * Builds this clone's index on first run, or syncs it afterwards. Never
 * throws or exits non-zero, so it can't break `npm install`.
 */
function index() {
	if ( process.env.CI ) {
		return;
	}
	if ( ! existsSync( join( root, '.git' ) ) ) {
		return;
	}
	if ( ! existsSync( localShim ) ) {
		return; // devDependencies not installed (e.g. --omit=dev).
	}
	try {
		const initialized = existsSync(
			join( root, '.codegraph', 'codegraph.db' )
		);
		const result = initialized
			? runLocal( [ 'sync', '--quiet' ] )
			: runLocal( [ 'init', '--yes' ] );
		if ( result.error || result.status !== 0 ) {
			warn(
				`indexing failed (${
					result.error?.message ?? `exit ${ result.status }`
				}); agents will fall back to normal file search.`
			);
		}
		// A version mismatch is worth repeating; "not wired up" only once, when
		// the index is first built, so later installs stay quiet.
		const pinned = pinnedVersion();
		const installed = globalVersion();
		if ( installed && installed !== pinned ) {
			warn(
				`global CLI is ${ installed }, this repo pins ${ pinned }. Run "npm run setup:ai" to update it.`
			);
		} else if ( ! installed && ! initialized ) {
			warn(
				'AI agents are not wired up on this machine yet. Run "npm run setup:ai" once.'
			);
		}
	} catch ( error ) {
		warn( `skipped (${ error.message }).` );
	}
}

/**
 * One-time, per-machine setup: global CLI at the pinned version, telemetry
 * off, MCP server wired into the agents, then this clone's index.
 */
function setup() {
	const pinned = pinnedVersion();
	const installed = globalVersion();
	if ( installed !== pinned ) {
		log(
			installed
				? `updating the global CLI from ${ installed } to ${ pinned }...`
				: `installing the global CLI ${ pinned }...`
		);
		const npm = runGlobal( 'npm', [
			'install',
			'--global',
			`${ PACKAGE }@${ pinned }`,
		] );
		if ( npm.status !== 0 || globalVersion() !== pinned ) {
			warn(
				`could not install ${ PACKAGE }@${ pinned } globally. Install it by hand, then re-run "npm run setup:ai".`
			);
			process.exit( 1 );
		}
	} else {
		log( `global CLI ${ pinned } already installed.` );
	}

	// Saved per user, so the MCP servers agents launch stay quiet too.
	const telemetry = runGlobal(
		'codegraph',
		[ 'telemetry', 'off' ],
		false,
		false
	);
	if ( telemetry.status !== 0 ) {
		warn(
			'could not turn telemetry off; run "codegraph telemetry off" by hand.'
		);
	}

	const targets = process.env.CODEGRAPH_TARGETS || DEFAULT_TARGETS;
	log( `wiring the MCP server into: ${ targets }` );
	const install = runGlobal( 'codegraph', [
		'install',
		`--target=${ targets }`,
		'--location=global',
		'--yes',
	] );
	if ( install.status !== 0 ) {
		warn( '"codegraph install" failed; see its output above.' );
		process.exit( 1 );
	}

	index();
	log(
		'done. Restart Claude Code, the Copilot CLI and your JetBrains IDE so they load the MCP server. Undo with "codegraph uninstall".'
	);
}

const command = process.argv[ 2 ];
if ( command === 'index' ) {
	index();
} else if ( command === 'setup' ) {
	setup();
} else {
	warn( 'usage: node scripts/codegraph.mjs index|setup' );
	process.exit( 1 );
}
