/**
 * External dependencies
 */
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Internal dependencies
 */
import { runCli } from './fixtures/run-cli.js';
import {
	getBatchSizes,
	getRequestLog,
	resetRequestLog,
	setBatchBehavior,
	setCacheFixture,
	startFixture,
	type Fixture,
} from './fixtures/server.js';

let fixture: Fixture;
const dirs: string[] = [];

beforeAll( async () => {
	fixture = await startFixture();
} );

afterAll( async () => {
	await fixture.close();
	for ( const dir of dirs ) {
		rmSync( dir, { recursive: true, force: true } );
	}
} );

/** A shared config + cache directory for one test, so calls share a cache. */
let configDir: string;
let cacheDir: string;

beforeEach( () => {
	configDir = mkdtempSync( join( tmpdir(), 'wrapido-cache-it-' ) );
	cacheDir = join( configDir, 'cache' );
	dirs.push( configDir );
	setCacheFixture();
	setBatchBehavior();
	resetRequestLog();
} );

/**
 * Runs the CLI against the fixture with this test's shared cache.
 * @param args The CLI arguments (`--url` is added unless the args start with `cache`).
 * @param env  Extra environment variables.
 * @return The execa result.
 */
function run( args: string[], env: Record< string, string > = {} ) {
	const withUrl =
		args[ 0 ] === 'cache'
			? args
			: [ ...args, `--url=${ fixture.baseUrl }` ];
	return runCli( [ ...withUrl, '--quiet', '--no-color' ], {
		env: {
			WRAPIDO_CONFIG_DIR: configDir,
			WRAPIDO_CACHE_DIR: cacheDir,
			...env,
		},
	} );
}

/**
 * Runs a command and returns the requests it sent, as `METHOD /path` strings.
 * @param args The CLI arguments.
 * @param env  Extra environment variables.
 * @return The result and the requests.
 */
async function runLogged(
	args: string[],
	env: Record< string, string > = {}
): Promise< {
	result: Awaited< ReturnType< typeof run > >;
	requests: string[];
} > {
	resetRequestLog();
	const result = await run( args, env );
	return {
		result,
		requests: getRequestLog().map(
			( r ) => `${ r.method } ${ r.path }${ r.search }`
		),
	};
}

/** @return The cache entry files currently on disk. */
function cacheFiles(): string[] {
	try {
		return readdirSync( cacheDir ).filter( ( f ) => f.endsWith( '.json' ) );
	} catch {
		return [];
	}
}

describe( 'lookup cache', () => {
	it( 'serves discovery, index and schema from the cache on a second run, with identical output', async () => {
		const cold = await runLogged( [
			'wp/v2',
			'widgets',
			'list',
			'--format=json',
		] );
		expect( cold.result.exitCode ).toBe( 0 );
		expect( cold.requests ).toEqual( [
			'HEAD /',
			'GET /wp-json/',
			'OPTIONS /wp-json/wp/v2/widgets',
			'GET /wp-json/wp/v2/widgets?context=view',
		] );

		const warm = await runLogged( [
			'wp/v2',
			'widgets',
			'list',
			'--format=json',
		] );
		expect( warm.result.exitCode ).toBe( 0 );
		expect( warm.requests ).toEqual( [
			'GET /wp-json/wp/v2/widgets?context=view',
		] );
		expect( warm.result.stdout ).toBe( cold.result.stdout );
		expect( warm.result.stderr ).toBe( cold.result.stderr );
	} );

	it( 'keeps agent-mode output identical between cold and warm runs', async () => {
		const env = { WRAPIDO_AGENT: '1' };
		const cold = await runLogged( [ 'wp/v2', 'widgets' ], env );
		const warm = await runLogged( [ 'wp/v2', 'widgets' ], env );
		expect( cold.result.exitCode ).toBe( 0 );
		expect( warm.requests ).toEqual( [] );
		expect( warm.result.stdout ).toBe( cold.result.stdout );
	} );

	it( '--no-cache skips cache reads but still refreshes the cache', async () => {
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		const uncached = await runLogged( [
			'wp/v2',
			'widgets',
			'list',
			'--no-cache',
		] );
		expect( uncached.requests ).toHaveLength( 4 );
		const after = await runLogged( [ 'wp/v2', 'widgets', 'list' ] );
		expect( after.requests ).toHaveLength( 1 );
	} );

	it( 'cache: false in a project config file disables cache reads', async () => {
		const cwd = mkdtempSync( join( tmpdir(), 'wrapido-cache-yml-' ) );
		dirs.push( cwd );
		writeFileSync( join( cwd, 'wrapido.yml' ), 'cache: false\n' );
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		resetRequestLog();
		const result = await runCli(
			[
				'wp/v2',
				'widgets',
				'list',
				`--url=${ fixture.baseUrl }`,
				'--quiet',
			],
			{
				cwd,
				env: {
					WRAPIDO_CONFIG_DIR: configDir,
					WRAPIDO_CACHE_DIR: cacheDir,
				},
			}
		);
		expect( result.exitCode ).toBe( 0 );
		expect( getRequestLog() ).toHaveLength( 4 );
	} );

	it( 'still sends a dynamic --cache=<value> field to the API', async () => {
		const { result, requests } = await runLogged( [
			'wp/v2',
			'widgets',
			'list',
			'--cache=1',
		] );
		expect( result.exitCode ).toBe( 0 );
		expect( requests.at( -1 ) ).toContain( 'cache=1' );
	} );

	it( 'refetches an expired entry', async () => {
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		for ( const file of cacheFiles() ) {
			const path = join( cacheDir, file );
			const entry = JSON.parse( readFileSync( path, 'utf8' ) );
			entry.storedAt -= 25 * 60 * 60 * 1000;
			writeFileSync( path, JSON.stringify( entry ) );
		}
		const { result, requests } = await runLogged( [
			'wp/v2',
			'widgets',
			'list',
		] );
		expect( result.exitCode ).toBe( 0 );
		expect( requests ).toHaveLength( 4 );
	} );

	it( 'ignores a corrupt cache file', async () => {
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		for ( const file of cacheFiles() ) {
			writeFileSync( join( cacheDir, file ), '{not json' );
		}
		const { result, requests } = await runLogged( [
			'wp/v2',
			'widgets',
			'list',
		] );
		expect( result.exitCode ).toBe( 0 );
		expect( requests ).toHaveLength( 4 );
	} );

	it( 'refetches a cached index that lacks a route added since', async () => {
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		setCacheFixture( { lateRoute: true } );
		const warm = await run( [
			'wp/v2',
			'late-route',
			'list',
			'--format=json',
		] );
		const fresh = await run( [
			'wp/v2',
			'late-route',
			'list',
			'--format=json',
			'--no-cache',
		] );
		expect( warm.exitCode ).toBe( 0 );
		expect( warm.stdout ).toBe( fresh.stdout );
		expect( warm.stderr ).toBe( fresh.stderr );

		const introspect = await run( [ 'wp/v2', 'late-route' ] );
		expect( introspect.exitCode ).toBe( 0 );
	} );

	it( 'gives the same local error as a fresh run when a cached schema predates a newly required arg', async () => {
		setCacheFixture( { lateRoute: true } );
		await run( [ 'wp/v2', 'late-route' ] );
		setCacheFixture( { lateRoute: true, requireTitle: true } );

		const warm = await runLogged( [ 'wp/v2', 'late-route', 'create' ] );
		const fresh = await runLogged( [
			'wp/v2',
			'late-route',
			'create',
			'--no-cache',
		] );
		expect( fresh.result.exitCode ).toBe( 1 );
		expect( warm.result.exitCode ).toBe( fresh.result.exitCode );
		expect( warm.result.stdout ).toBe( fresh.result.stdout );
		expect( warm.result.stderr ).toBe( fresh.result.stderr );
	} );

	it( 'generate always uses a fresh schema, so a newly required arg is still synthesized', async () => {
		setCacheFixture( { lateRoute: true } );
		await run( [ 'wp/v2', 'late-route' ] );
		setCacheFixture( { lateRoute: true, requireTitle: true } );

		// Not `run()`: the "not supplied" note is hidden by --quiet.
		const result = await runCli(
			[
				'wp/v2',
				'late-route',
				'generate',
				'--count=1',
				`--url=${ fixture.baseUrl }`,
			],
			{
				env: {
					WRAPIDO_AGENT: '1',
					WRAPIDO_CONFIG_DIR: configDir,
					WRAPIDO_CACHE_DIR: cacheDir,
				},
			}
		);
		expect( result.exitCode ).toBe( 0 );
		expect( result.stderr ).toContain( '--title not supplied' );
	} );

	it( "doesn't retry or clear the cache for an ordinary not-found item", async () => {
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		const missing = await runLogged( [
			'wp/v2',
			'widgets',
			'get',
			'999999',
		] );
		expect( missing.result.exitCode ).toBe( 1 );
		expect( missing.requests ).toEqual( [
			'GET /wp-json/wp/v2/widgets/999999?context=view',
		] );
		expect( cacheFiles().length ).toBeGreaterThan( 0 );
	} );

	it( 'plans batches from a fresh index, so a changed batch limit is honoured', async () => {
		setBatchBehavior( { maxItems: 3 } );
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		setBatchBehavior( { maxItems: 10 } );
		const result = await run( [
			'wp/v2',
			'widgets',
			'generate',
			'--count=6',
		] );
		expect( result.exitCode ).toBe( 0 );
		expect( getBatchSizes() ).toEqual( [ 5 ] );
	} );

	it( 'stores no query string or credentials from the site URL', async () => {
		const result = await runCli(
			[
				'wp/v2',
				'widgets',
				'list',
				`--url=${ fixture.baseUrl }/?secret=cache-secret-query`,
				'--quiet',
			],
			{
				env: {
					WRAPIDO_CONFIG_DIR: configDir,
					WRAPIDO_CACHE_DIR: cacheDir,
				},
			}
		);
		expect( result.exitCode ).toBe( 0 );
		expect( cacheFiles().length ).toBeGreaterThan( 0 );
		for ( const file of cacheFiles() ) {
			expect(
				readFileSync( join( cacheDir, file ), 'utf8' )
			).not.toContain( 'cache-secret-query' );
		}
	} );

	it( 'writes no username or password into the cache', async () => {
		await run( [
			'wp/v2',
			'widgets',
			'list',
			'--username=cache-secret-user',
			'--password=cache-secret-pw',
		] );
		expect( cacheFiles().length ).toBeGreaterThan( 0 );
		for ( const file of cacheFiles() ) {
			const text = readFileSync( join( cacheDir, file ), 'utf8' );
			expect( text ).not.toContain( 'cache-secret-user' );
			expect( text ).not.toContain( 'cache-secret-pw' );
		}
	} );

	it( 'keeps cached route data separate per user', async () => {
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		const asUser = await runLogged( [
			'wp/v2',
			'widgets',
			'list',
			'--username=admin',
			'--password=pw',
		] );
		// Discovery is shared; the index and schema are fetched for this user.
		expect( asUser.requests ).toEqual( [
			'GET /wp-json/',
			'OPTIONS /wp-json/wp/v2/widgets',
			'GET /wp-json/wp/v2/widgets?context=view',
		] );
	} );
} );

describe( 'wrapido cache', () => {
	it( 'lists entries as a table, as JSON, and as JSON in agent mode', async () => {
		const empty = await run( [ 'cache', 'list' ] );
		expect( empty.exitCode ).toBe( 0 );
		expect( empty.stdout ).toBe( 'The lookup cache is empty.' );

		await run( [ 'wp/v2', 'widgets', 'list' ] );

		const table = await run( [ 'cache', 'list' ] );
		expect( table.exitCode ).toBe( 0 );
		expect( table.stdout ).toContain( 'discovery' );
		expect( table.stdout ).toContain( 'schema' );

		const json = await run( [ 'cache', 'list', '--format=json' ] );
		const rows = JSON.parse( json.stdout );
		expect( rows.map( ( r: { kind: string } ) => r.kind ) ).toEqual( [
			'discovery',
			'index',
			'schema',
		] );
		expect( rows[ 0 ] ).toMatchObject( {
			site: fixture.baseUrl,
			api_root: `${ fixture.baseUrl }/wp-json/`,
		} );

		const agent = await run( [ 'cache', 'list' ], { WRAPIDO_AGENT: '1' } );
		expect( JSON.parse( agent.stdout ) ).toHaveLength( 3 );
	} );

	it( 'clears everything, one site, or the --url site', async () => {
		const other = `${ fixture.baseUrl }/no-app-passwords`;
		await run( [ 'wp/v2', 'widgets', 'list' ] );
		await runCli( [ `--url=${ other }`, 'wp/v2', '--quiet' ], {
			env: { WRAPIDO_CONFIG_DIR: configDir, WRAPIDO_CACHE_DIR: cacheDir },
		} );
		expect( cacheFiles() ).toHaveLength( 5 );

		// Split host/path: matched by its REST API root as well as its URL.
		const byApiRoot = await run( [
			'cache',
			'clear',
			`${ other }/wp-json/`,
		] );
		expect( byApiRoot.stdout ).toContain( 'cleared 2 cache entries' );
		expect( cacheFiles() ).toHaveLength( 3 );

		const byFlag = await run( [
			'cache',
			'clear',
			`--url=${ fixture.baseUrl }`,
			'--format=json',
		] );
		expect( JSON.parse( byFlag.stdout ) ).toEqual( { cleared: 3 } );

		await run( [ 'wp/v2', 'widgets', 'list' ] );
		const all = await run( [ 'cache', 'clear' ] );
		expect( all.stdout ).toBe( 'Success: cleared 3 cache entries.' );
		expect( cacheFiles() ).toHaveLength( 0 );
	} );

	it( 'rejects an unknown subcommand with usage, and prints usage for --help', async () => {
		const bad = await run( [ 'cache', 'bogus' ] );
		expect( bad.exitCode ).toBe( 1 );
		expect( bad.stderr ).toContain( 'Usage: wrapido cache <list|clear>' );

		const help = await run( [ 'cache', '--help' ] );
		expect( help.exitCode ).toBe( 0 );
		expect( help.stdout ).toContain( 'Usage: wrapido cache <list|clear>' );
	} );
} );

describe( 'cache warm-up on auth', () => {
	it( 'add caches the index for the new credential, so the next command skips it', async () => {
		const add = await run( [
			'auth',
			'application-passwords',
			'add',
			fixture.baseUrl,
			'--username=admin',
			'--password=secret-app-pw',
		] );
		expect( add.exitCode ).toBe( 0 );

		const next = await runLogged( [ 'wp/v2', 'widgets', 'list' ] );
		expect( next.result.exitCode ).toBe( 0 );
		expect( next.requests ).not.toContain( 'GET /wp-json/' );
		expect( next.requests ).not.toContain( 'HEAD /' );
	} );

	it( 'add --skip-verify makes no request at all', async () => {
		const { result, requests } = await runLogged( [
			'auth',
			'application-passwords',
			'add',
			fixture.baseUrl,
			'--username=admin',
			'--password=secret-app-pw',
			'--skip-verify',
		] );
		expect( result.exitCode ).toBe( 0 );
		expect( requests ).toEqual( [] );
	} );

	it( 'remove clears the site from the cache', async () => {
		await run( [
			'auth',
			'application-passwords',
			'add',
			fixture.baseUrl,
			'--username=admin',
			'--password=secret-app-pw',
		] );
		expect( cacheFiles().length ).toBeGreaterThan( 0 );
		const remove = await run( [
			'auth',
			'application-passwords',
			'remove',
			fixture.baseUrl,
		] );
		expect( remove.exitCode ).toBe( 0 );
		expect( cacheFiles() ).toHaveLength( 0 );
	} );
} );
