/**
 * Benchmarks `generate` against the integration test fixture with injected
 * per-request latency (a real site can't take throwaway content), and
 * snapshots stdout/stderr so a change can be checked for identical output
 * against a baseline build. Dev tooling only, never part of the published CLI.
 *
 * Usage (needs tsx, for the TypeScript fixture):
 *   npx tsx scripts/perf/generate-bench.js [--cli=dist/cli.js] [--latency=150]
 *     [--snapshots=<dir>] [--compare=<dir>]
 *
 * Every scenario runs once, in a fixed order, against a fixture started fresh
 * by this process, so two invocations (baseline build, new build) create the
 * same ids and their output can be compared byte for byte.
 */

/**
 * External dependencies
 */
import { spawn } from 'node:child_process';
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

/**
 * Internal dependencies
 */
import {
	getRequestLog,
	resetRequestLog,
	setBatchBehavior,
	setLatency,
	startFixture,
} from '../../test/integration/fixtures/server.ts';

const root = fileURLToPath( new URL( '../..', import.meta.url ) );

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

const cli = resolve( arg( 'cli', join( root, 'dist/cli.js' ) ) );
const latency = Number( arg( 'latency', '150' ) );
const snapshots = arg( 'snapshots', '' );
const compare = arg( 'compare', '' );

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

/**
 * The scenarios: a name, the batch behaviour, generate's extra args, and
 * whether to run in agent mode (plain-text stderr, so it can be compared).
 */
const SCENARIOS = [];
for ( const count of [ 1, 10, 30 ] ) {
	for ( const batch of [ 'normal', 'absent' ] ) {
		SCENARIOS.push( {
			name: `count-${ count }-${ batch }`,
			batch,
			args: [ `--count=${ count }` ],
			agent: false,
		} );
	}
}
SCENARIOS.push(
	{
		name: 'json-10-normal-agent',
		batch: 'normal',
		args: [ '--count=10', '--format=json' ],
		agent: true,
	},
	{
		name: 'bad-location-7-normal-agent',
		batch: 'normal',
		args: [ '--count=7', '--title=bad-location' ],
		agent: true,
	},
	{
		name: 'fail-second-7-agent',
		batch: 'fail-second',
		args: [ '--count=7' ],
		agent: true,
	}
);

const fixture = await startFixture();
setLatency( latency );
if ( snapshots ) {
	mkdirSync( snapshots, { recursive: true } );
}

const rows = [];
let mismatches = 0;
for ( const scenario of SCENARIOS ) {
	setBatchBehavior( { mode: scenario.batch, maxItems: 25 } );
	resetRequestLog();
	const dir = mkdtempSync( join( tmpdir(), 'wrapido-genbench-' ) );
	const env = { ...process.env, WRAPIDO_CONFIG_DIR: dir, NO_COLOR: '1' };
	for ( const name of AGENT_ENV ) {
		delete env[ name ];
	}
	if ( scenario.agent ) {
		env.WRAPIDO_AGENT = '1';
	}
	const args = [
		cli,
		'wp/v2',
		'widgets',
		'generate',
		...scenario.args,
		`--url=${ fixture.baseUrl }`,
		'--no-color',
		...( scenario.agent ? [] : [ '--quiet' ] ),
	];
	// Asynchronous spawn: the fixture serves from this same event loop.
	const start = performance.now();
	const result = await new Promise( ( done ) => {
		const child = spawn( process.execPath, args, { env } );
		let stdout = '';
		let stderr = '';
		child.stdout.on( 'data', ( d ) => ( stdout += d ) );
		child.stderr.on( 'data', ( d ) => ( stderr += d ) );
		child.on( 'close', ( status ) => done( { stdout, stderr, status } ) );
	} );
	const wallMs = Math.round( performance.now() - start );
	rmSync( dir, { recursive: true, force: true } );
	const requests = getRequestLog();
	const byKind = {};
	for ( const r of requests ) {
		const key = `${ r.method } ${ r.path.replace( /\/\d+$/, '/<id>' ) }`;
		byKind[ key ] = ( byKind[ key ] ?? 0 ) + 1;
	}
	// The fixture's port and Node's own process id differ between runs.
	const normalize = ( text ) =>
		text
			.split( fixture.baseUrl )
			.join( 'BASE' )
			.replace( /\(node:\d+\)/g, '(node:PID)' );
	const snapshot = `[exit ${ result.status }]\n--- stdout\n${ normalize(
		result.stdout
	) }\n--- stderr\n${ normalize( result.stderr ) }\n`;
	if ( snapshots ) {
		writeFileSync( join( snapshots, `${ scenario.name }.txt` ), snapshot );
	}
	let same = '';
	if ( compare ) {
		const file = join( compare, `${ scenario.name }.txt` );
		same =
			existsSync( file ) && readFileSync( file, 'utf8' ) === snapshot
				? 'same'
				: 'DIFF';
		if ( same === 'DIFF' ) {
			mismatches++;
		}
	}
	rows.push( {
		name: scenario.name,
		wallMs,
		requests: requests.length,
		byKind: Object.entries( byKind )
			.map( ( [ k, n ] ) => `${ k }×${ n }` )
			.join( ', ' ),
		same,
	} );
}
await fixture.close();

process.stdout.write(
	`| scenario (latency ${ latency }ms) | wall ms | requests | by kind | output |\n|---|---|---|---|---|\n`
);
for ( const r of rows ) {
	process.stdout.write(
		`| ${ r.name } | ${ r.wallMs } | ${ r.requests } | ${ r.byKind } | ${ r.same } |\n`
	);
}
if ( mismatches ) {
	process.stderr.write( `${ mismatches } output mismatch(es).\n` );
	process.exit( 1 );
}
