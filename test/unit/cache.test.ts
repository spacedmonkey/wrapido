/**
 * External dependencies
 */
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Internal dependencies
 */
import {
	CACHE_TTL_MS,
	cacheClear,
	cacheDir,
	cacheGet,
	cacheHitCount,
	cacheList,
	cacheSet,
	setCacheEnabled,
} from '../../src/core/cache.js';

const SITE = {
	siteUrl: 'https://example.com',
	apiRoot: 'https://api.example.com/wp-json/',
};

let dir: string;

beforeEach( () => {
	dir = mkdtempSync( join( tmpdir(), 'wrapido-cache-unit-' ) );
	process.env.WRAPIDO_CACHE_DIR = dir;
	setCacheEnabled( true );
} );

afterEach( () => {
	delete process.env.WRAPIDO_CACHE_DIR;
	setCacheEnabled( true );
	rmSync( dir, { recursive: true, force: true } );
} );

/** @return The entry files in the cache directory. */
function files(): string[] {
	return readdirSync( dir ).filter( ( f ) => f.endsWith( '.json' ) );
}

describe( 'cache', () => {
	it( 'uses WRAPIDO_CACHE_DIR', () => {
		expect( cacheDir() ).toBe( dir );
	} );

	it( 'round-trips a value and counts the hit', () => {
		const before = cacheHitCount();
		cacheSet( 'index', SITE, 'key-a', { routes: {} } );
		expect( cacheGet( 'index', 'key-a' ) ).toEqual( { routes: {} } );
		expect( cacheHitCount() ).toBe( before + 1 );
		expect( cacheGet( 'schema', 'key-a' ) ).toBeUndefined();
		expect( cacheGet( 'index', 'key-b' ) ).toBeUndefined();
	} );

	it( 'writes owner-only files and leaves no temporary file behind', () => {
		cacheSet( 'discovery', SITE, 'key', 'https://api.example.com/' );
		const names = readdirSync( dir );
		expect( names ).toHaveLength( 1 );
		expect( names[ 0 ] ).toMatch( /^[0-9a-f]{64}\.json$/ );
		if ( process.platform !== 'win32' ) {
			expect(
				statSync( join( dir, names[ 0 ] as string ) )
					.mode.toString( 8 )
					.slice( -3 )
			).toBe( '600' );
		}
	} );

	it( 'treats an expired entry as a miss and deletes it', () => {
		cacheSet( 'index', SITE, 'key', { routes: {} } );
		const file = join( dir, files()[ 0 ] as string );
		const entry = JSON.parse( readFileSync( file, 'utf8' ) );
		entry.storedAt = Date.now() - CACHE_TTL_MS - 1000;
		writeFileSync( file, JSON.stringify( entry ) );
		expect( cacheGet( 'index', 'key' ) ).toBeUndefined();
		expect( files() ).toHaveLength( 0 );
	} );

	it( 'treats an entry from the future as a miss', () => {
		cacheSet( 'index', SITE, 'key', { routes: {} } );
		const file = join( dir, files()[ 0 ] as string );
		const entry = JSON.parse( readFileSync( file, 'utf8' ) );
		entry.storedAt = Date.now() + 60_000;
		writeFileSync( file, JSON.stringify( entry ) );
		expect( cacheGet( 'index', 'key' ) ).toBeUndefined();
	} );

	it( 'treats a corrupt entry as a miss and deletes it', () => {
		cacheSet( 'index', SITE, 'key', { routes: {} } );
		const file = join( dir, files()[ 0 ] as string );
		writeFileSync( file, '{nope' );
		expect( cacheGet( 'index', 'key' ) ).toBeUndefined();
		expect( files() ).toHaveLength( 0 );
	} );

	it( 'skips reads (but not writes) while disabled', () => {
		setCacheEnabled( false );
		cacheSet( 'index', SITE, 'key', { routes: {} } );
		expect( cacheGet( 'index', 'key' ) ).toBeUndefined();
		setCacheEnabled( true );
		expect( cacheGet( 'index', 'key' ) ).toEqual( { routes: {} } );
	} );

	it( 'never throws when the directory cannot be written', () => {
		const blocker = join( dir, 'blocked' );
		writeFileSync( blocker, 'a file, not a directory' );
		process.env.WRAPIDO_CACHE_DIR = join( blocker, 'cache' );
		expect( () =>
			cacheSet( 'index', SITE, 'key', { routes: {} } )
		).not.toThrow();
		expect( cacheGet( 'index', 'key' ) ).toBeUndefined();
		expect( cacheClear() ).toBe( 0 );
		expect( cacheList() ).toEqual( [] );
	} );

	it( 'clears by site URL or API root, or everything', () => {
		cacheSet( 'discovery', SITE, 'a', 'x' );
		cacheSet( 'index', SITE, 'b', {} );
		cacheSet(
			'index',
			{
				siteUrl: 'https://other.example',
				apiRoot: 'https://other.example/wp-json/',
			},
			'c',
			{}
		);
		expect( cacheClear( 'https://nothing.example' ) ).toBe( 0 );
		expect( cacheClear( 'api.example.com/wp-json/' ) ).toBe( 2 );
		cacheSet( 'index', SITE, 'b', {} );
		expect( cacheClear( 'example.com/' ) ).toBe( 1 );
		expect( cacheClear() ).toBe( 1 );
		expect( files() ).toHaveLength( 0 );
	} );

	it( 'ignores an invalid URL when clearing', () => {
		cacheSet( 'index', SITE, 'b', {} );
		expect( cacheClear( 'http://[bad' ) ).toBe( 0 );
		expect( files() ).toHaveLength( 1 );
	} );

	it( 'lists entries sorted by site then kind', () => {
		cacheSet( 'schema', SITE, 's', {} );
		cacheSet( 'discovery', SITE, 'd', 'x' );
		const rows = cacheList();
		expect( rows.map( ( r ) => r.kind ) ).toEqual( [
			'discovery',
			'schema',
		] );
		expect( rows[ 0 ] ).toMatchObject( {
			site: SITE.siteUrl,
			api_root: SITE.apiRoot,
			age: '0s',
		} );
		expect( rows[ 0 ]?.size ).toBeGreaterThan( 0 );
	} );
} );
