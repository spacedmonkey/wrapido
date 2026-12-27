/**
 * Profiles a fixed suite of read-only wrapido commands against a real
 * WordPress site: for each command, wall time (median/min over several runs,
 * cold and warm), how many HTTP requests it made, and a stdout snapshot so a
 * change can be checked for byte-identical output against a baseline build.
 * Dev tooling only, never part of the published CLI.
 *
 * Usage:
 *   node scripts/perf/profile-site.js --url=<site> [--cli=dist/cli.js]
 *     [--runs=5] [--snapshots=<dir>] [--compare=<dir>] [--only=<substr>]
 *     [--cold-only]
 *
 * `--snapshots` writes each command's stdout there; `--compare` diffs this
 * run's stdout against a directory written earlier (exit 1 on a mismatch).
 * "Cold" runs get a fresh config/cache directory every time, "warm" runs share
 * one that a discarded priming run has already filled.
 */

/**
 * External dependencies
 */
import { spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath( new URL( '../..', import.meta.url ) );
const timer = join( root, 'scripts/perf/fetch-timer.js' );

/**
 * Reads a `--name=value` argument.
 * @param {string} name     The flag name, without dashes.
 * @param {string} fallback The value when the flag is absent.
 * @return {string} The flag's value.
 */
function arg( name, fallback ) {
	const found = process.argv.find( ( a ) => a.startsWith( `--${ name }=` ) );
	return found ? found.slice( name.length + 3 ) : fallback;
}

const url = arg( 'url', '' );
if ( ! url ) {
	process.stderr.write( 'Usage: profile-site.js --url=<site> [...]\n' );
	process.exit( 2 );
}
const cli = resolve( arg( 'cli', join( root, 'dist/cli.js' ) ) );
const runs = Number( arg( 'runs', '5' ) );
const snapshots = arg( 'snapshots', '' );
const compare = arg( 'compare', '' );
const only = arg( 'only', '' );
const coldOnly = process.argv.includes( '--cold-only' );

/** Every env var that can switch agent mode on; unset for human runs. */
const AGENT_ENV = [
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
];

/** The suite: a name (also the snapshot file name), args, and agent mode. */
const SUITE = [
	{ name: 'namespaces', args: [] },
	{ name: 'routes', args: [ 'wp/v2' ] },
	{ name: 'introspect', args: [ 'wp/v2', 'posts' ] },
	{ name: 'help-wpcli', args: [ 'wp/v2', 'posts', '--help' ] },
	{ name: 'help-usage', args: [ 'help', 'wp/v2', 'posts', 'list' ] },
	{ name: 'list-5', args: [ 'wp/v2', 'posts', 'list', '--per_page=5' ] },
	{
		name: 'list-5-json',
		args: [ 'wp/v2', 'posts', 'list', '--per_page=5', '--format=json' ],
	},
	{ name: 'get', args: [ 'wp/v2', 'posts', 'get', '711' ] },
	{ name: 'exists', args: [ 'wp/v2', 'posts', 'exists', '711' ] },
	{ name: 'list-ids', args: [ 'wp/v2', 'posts', 'list', '--format=ids' ] },
	{
		name: 'list-all-ids',
		args: [ 'wp/v2', 'posts', 'list', '--per_page=-1', '--format=ids' ],
	},
	{
		name: 'list-all-count',
		args: [ 'wp/v2', 'posts', 'list', '--per_page=-1', '--format=count' ],
	},
	{
		name: 'agent-list-ids',
		args: [ 'wp/v2', 'posts', 'list', '--format=ids' ],
		agent: true,
	},
	{
		name: 'agent-introspect',
		args: [ 'wp/v2', 'posts' ],
		agent: true,
	},
].filter( ( c ) => ! only || c.name.includes( only ) );

/**
 * Runs the CLI once.
 * @param {Object}   command       The suite entry.
 * @param {string[]} command.args  The CLI arguments.
 * @param {boolean}  command.agent Whether to run in agent mode.
 * @param {string}   dir           The config (and cache) directory to use.
 * @return {{wallMs: number, requests: number, stdout: string, status: number}} The outcome.
 */
function runOnce( command, dir ) {
	const log = join( dir, `perf-${ process.pid }.jsonl` );
	rmSync( log, { force: true } );
	const env = { ...process.env };
	for ( const name of AGENT_ENV ) {
		delete env[ name ];
	}
	if ( command.agent ) {
		env.WRAPIDO_AGENT = '1';
	}
	env.WRAPIDO_CONFIG_DIR = dir;
	env.WRAPIDO_CACHE_DIR = join( dir, 'cache' );
	env.WRAPIDO_PERF_LOG = log;
	env.NO_COLOR = '1';
	const start = performance.now();
	const result = spawnSync(
		process.execPath,
		[
			'--import',
			timer,
			cli,
			...command.args,
			`--url=${ url }`,
			'--quiet',
			'--no-color',
			'--no-pager',
		],
		{
			env,
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
			timeout: 90_000,
		}
	);
	const wallMs = Math.round( performance.now() - start );
	const lines = existsSync( log )
		? readFileSync( log, 'utf8' ).trim().split( '\n' )
		: [];
	const last = lines.length ? JSON.parse( lines[ lines.length - 1 ] ) : null;
	return {
		wallMs,
		requests: last ? last.requests.length : NaN,
		stdout: result.stdout,
		stderr: result.stderr,
		status: result.status ?? 1,
	};
}

/**
 * Runs the CLI once, retrying (up to twice) a run that failed in a way the
 * command itself shouldn't — a live site occasionally times out a request —
 * so one network hiccup doesn't skew a median or a snapshot.
 * @param {Object} command The suite entry.
 * @param {string} dir     The config (and cache) directory to use.
 * @return {Object} The outcome of the first successful attempt (or the last one), plus `retries`.
 */
function runWithRetry( command, dir ) {
	let run;
	for ( let attempt = 0; attempt < 3; attempt++ ) {
		run = runOnce( command, dir );
		if ( run.status === ( command.exit ?? 0 ) ) {
			return { ...run, retries: attempt };
		}
		process.stderr.write(
			`  ${ command.name }: exit ${ run.status }, retrying: ${ run.stderr
				.trim()
				.split( '\n' )
				.pop() }\n`
		);
	}
	return { ...run, retries: 3 };
}

/**
 * Median of a list of numbers.
 * @param {number[]} values The samples.
 * @return {number} Their median.
 */
function median( values ) {
	const sorted = [ ...values ].sort( ( a, b ) => a - b );
	const mid = Math.floor( sorted.length / 2 );
	return sorted.length % 2
		? sorted[ mid ]
		: Math.round( ( sorted[ mid - 1 ] + sorted[ mid ] ) / 2 );
}

/**
 * Masks content the site itself generates afresh on every request, so two
 * runs of the same build compare equal: WordPress's image lightbox block
 * renders a random `uniqid()` (13 hex digits) into `imageId`/`data-wp-key`.
 * @param {string} text Raw stdout.
 * @return {string} The text with those ids masked.
 */
function normalize( text ) {
	return text.replace( /\b[0-9a-f]{13}\b/g, '<uniqid>' );
}

if ( snapshots ) {
	mkdirSync( snapshots, { recursive: true } );
}

const rows = [];
let mismatches = 0;
for ( const command of SUITE ) {
	const cold = [];
	let retries = 0;
	let coldRequests = NaN;
	let stdout = '';
	for ( let i = 0; i < runs; i++ ) {
		const dir = mkdtempSync( join( tmpdir(), 'wrapido-perf-' ) );
		const run = runWithRetry( command, dir );
		rmSync( dir, { recursive: true, force: true } );
		retries += run.retries;
		cold.push( run.wallMs );
		coldRequests = run.requests;
		if ( i === 0 ) {
			stdout = `${ normalize( run.stdout ) }\n[exit ${ run.status }]\n`;
		}
	}
	const warm = [];
	let warmRequests = NaN;
	if ( ! coldOnly ) {
		const dir = mkdtempSync( join( tmpdir(), 'wrapido-perf-' ) );
		runWithRetry( command, dir );
		for ( let i = 0; i < runs; i++ ) {
			const run = runWithRetry( command, dir );
			retries += run.retries;
			warm.push( run.wallMs );
			warmRequests = run.requests;
		}
		rmSync( dir, { recursive: true, force: true } );
	}
	if ( snapshots ) {
		writeFileSync( join( snapshots, `${ command.name }.txt` ), stdout );
	}
	let same = '';
	if ( compare ) {
		const file = join( compare, `${ command.name }.txt` );
		const expected = existsSync( file ) ? readFileSync( file, 'utf8' ) : '';
		same = expected === stdout ? 'same' : 'DIFF';
		if ( same === 'DIFF' ) {
			mismatches++;
		}
	}
	rows.push( {
		command: command.name,
		coldMedian: median( cold ),
		coldMin: Math.min( ...cold ),
		coldRequests,
		warmMedian: warm.length ? median( warm ) : '',
		warmMin: warm.length ? Math.min( ...warm ) : '',
		warmRequests: warm.length ? warmRequests : '',
		output: same,
		retries,
	} );
	process.stderr.write( `${ command.name } done\n` );
}

const header =
	'| command | cold median ms | cold min | cold req | warm median ms | warm min | warm req | output | retries |';
process.stdout.write( `${ header }\n|---|---|---|---|---|---|---|---|---|\n` );
for ( const r of rows ) {
	process.stdout.write(
		`| ${ r.command } | ${ r.coldMedian } | ${ r.coldMin } | ${ r.coldRequests } | ${ r.warmMedian } | ${ r.warmMin } | ${ r.warmRequests } | ${ r.output } | ${ r.retries } |\n`
	);
}
if ( mismatches ) {
	process.stderr.write( `${ mismatches } output mismatch(es).\n` );
	process.exit( 1 );
}
