/**
 * External dependencies
 */
import { createHash } from 'node:crypto';
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Internal dependencies
 */
import { configDir, normalizeSiteUrl } from '../config.js';
import { isDebugOutput } from '../ui.js';
import { debugLog } from './debug.js';

/**
 * What a cache entry holds: the site URL → REST API root discovery result,
 * the site's root REST index, or one route's OPTIONS schema.
 */
export type CacheKind = 'discovery' | 'index' | 'schema';

/** How long an entry is trusted before it's refetched. */
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Bumped whenever the entry format changes, so old files read as misses. */
const FORMAT_VERSION = 1;

/** One entry as stored on disk. */
interface CacheEntry< T = unknown > {
	v: number;
	kind: CacheKind;
	/** The site URL the user typed, normalized (see `normalizeSiteUrl`). */
	siteUrl: string;
	/** The REST API root that site resolved to. */
	apiRoot: string;
	key: string;
	storedAt: number;
	value: T;
}

/** The sites an entry belongs to, for `cache list`/`cache clear <url>`. */
export interface CacheSite {
	siteUrl: string;
	apiRoot: string;
}

/** One row of `wrapido cache list`. */
export interface CacheListRow {
	site: string;
	api_root: string;
	kind: CacheKind;
	age: string;
	size: number;
}

/** How many lookups this process has served from the cache. */
let hits = 0;

/**
 * How many lookups have been served from the cache so far, so a caller can
 * tell whether a failure might be down to stale cached data.
 * @return The running count.
 */
export function cacheHitCount(): number {
	return hits;
}

/** Whether reads may be served from the cache (`--no-cache` turns this off). */
let readsEnabled = true;

/**
 * Turns cache reads on or off for this process (`--no-cache`, or `cache: false`
 * in a config file). Writes still happen when off, so a `--no-cache` run also
 * refreshes the cache for the next one.
 * @param enabled Whether lookups may be served from the cache.
 */
export function setCacheEnabled( enabled: boolean ): void {
	readsEnabled = enabled;
}

/**
 * Whether cache reads are on for this process.
 * @return False under `--no-cache`.
 */
export function isCacheEnabled(): boolean {
	return readsEnabled;
}

/**
 * The cache directory: `WRAPIDO_CACHE_DIR` when set, else `cache/` inside the
 * config directory (so `WRAPIDO_CONFIG_DIR` isolates it too).
 * @return The absolute directory path.
 */
export function cacheDir(): string {
	return process.env.WRAPIDO_CACHE_DIR || join( configDir, 'cache' );
}

/**
 * A stable SHA-256 hex digest, used for file names and to keep auth
 * identities out of the cache in plain text.
 * @param value The text to hash.
 * @return The hex digest.
 */
export function hashKey( value: string ): string {
	return createHash( 'sha256' ).update( value ).digest( 'hex' );
}

/**
 * The file an entry lives in.
 * @param kind The entry kind.
 * @param key  The entry key.
 * @return The absolute file path.
 */
function entryPath( kind: CacheKind, key: string ): string {
	return join( cacheDir(), `${ hashKey( `${ kind }|${ key }` ) }.json` );
}

/**
 * Logs a cache event under `--debug`.
 * @param line The message, without the `cache:` prefix.
 */
function log( line: string ): void {
	if ( isDebugOutput() ) {
		debugLog( `cache: ${ line }` );
	}
}

/**
 * Formats an age in milliseconds as a short human string (`42s`, `5m`, `3h`).
 * @param ms The age.
 * @return The formatted age.
 */
function formatAge( ms: number ): string {
	const seconds = Math.max( 0, Math.round( ms / 1000 ) );
	if ( seconds < 60 ) {
		return `${ seconds }s`;
	}
	if ( seconds < 3600 ) {
		return `${ Math.round( seconds / 60 ) }m`;
	}
	return `${ Math.round( seconds / 3600 ) }h`;
}

/**
 * Reads and validates an entry file, deleting it when expired or unreadable.
 * @param file The entry's file path.
 * @return The entry, or undefined if missing, corrupt or expired.
 */
function readEntry( file: string ): CacheEntry | undefined {
	let entry: CacheEntry;
	try {
		entry = JSON.parse( readFileSync( file, 'utf8' ) ) as CacheEntry;
	} catch ( error ) {
		if ( ( error as NodeJS.ErrnoException ).code !== 'ENOENT' ) {
			removeQuietly( file );
		}
		return undefined;
	}
	if (
		! entry ||
		entry.v !== FORMAT_VERSION ||
		typeof entry.storedAt !== 'number' ||
		Date.now() - entry.storedAt > CACHE_TTL_MS ||
		Date.now() < entry.storedAt
	) {
		removeQuietly( file );
		return undefined;
	}
	return entry;
}

/**
 * Deletes a file, ignoring any failure (a locked or already-removed entry is
 * just skipped).
 * @param file The file path.
 */
function removeQuietly( file: string ): void {
	try {
		rmSync( file, { force: true } );
	} catch {}
}

/**
 * The form of a site URL stored in the cache: normalized, and without any
 * userinfo, query string or fragment (which could carry a secret).
 * @param  url The site URL.
 * @return The cleaned URL.
 * @throws {Error} If `url` isn't a valid URL (a `CliError`).
 */
export function cacheSiteUrl( url: string ): string {
	const parsed = new URL( normalizeSiteUrl( url ) );
	parsed.username = '';
	parsed.password = '';
	parsed.search = '';
	parsed.hash = '';
	return parsed.toString().replace( /\/$/, '' );
}

/**
 * Reads a cached value, if one is stored, fresh, and reads are enabled.
 * Never throws: any problem is a miss.
 * @param kind The entry kind.
 * @param key  The entry key.
 * @return The cached value, or undefined on a miss.
 */
export function cacheGet< T >( kind: CacheKind, key: string ): T | undefined {
	if ( ! readsEnabled ) {
		return undefined;
	}
	try {
		const entry = readEntry( entryPath( kind, key ) );
		if ( ! entry || entry.kind !== kind || entry.key !== key ) {
			log( `miss ${ kind } ${ key.split( '|' )[ 0 ] }` );
			return undefined;
		}
		hits++;
		log(
			`hit ${ kind } ${ key.split( '|' )[ 0 ] } (age ${ formatAge(
				Date.now() - entry.storedAt
			) })`
		);
		return entry.value as T;
	} catch {
		return undefined;
	}
}

/**
 * Stores a value. Written to a temporary file and renamed into place, so a
 * concurrent reader never sees a half-written entry. Never throws: a cache
 * that can't be written is just a cache that misses next time.
 * @param kind  The entry kind.
 * @param site  The site the entry belongs to.
 * @param key   The entry key.
 * @param value The value to store (must be JSON-serializable).
 */
export function cacheSet(
	kind: CacheKind,
	site: CacheSite,
	key: string,
	value: unknown
): void {
	try {
		const dir = cacheDir();
		mkdirSync( dir, { recursive: true, mode: 0o700 } );
		// mkdir's mode only applies to a directory it creates.
		try {
			chmodSync( dir, 0o700 );
		} catch {}
		const file = entryPath( kind, key );
		const entry: CacheEntry = {
			v: FORMAT_VERSION,
			kind,
			siteUrl: safeSiteUrl( site.siteUrl ) ?? site.apiRoot,
			apiRoot: site.apiRoot,
			key,
			storedAt: Date.now(),
			value,
		};
		const temp = `${ file }.${ process.pid }.${ Date.now() }.tmp`;
		try {
			writeFileSync( temp, JSON.stringify( entry ), { mode: 0o600 } );
			renameSync( temp, file );
		} catch ( error ) {
			rmSync( temp, { force: true } );
			throw error;
		}
		log( `write ${ kind } ${ key.split( '|' )[ 0 ] }` );
	} catch ( error ) {
		log(
			`write failed: ${
				error instanceof Error ? error.message : String( error )
			}`
		);
	}
}

/**
 * Removes one entry. Never throws.
 * @param kind The entry kind.
 * @param key  The entry key.
 */
export function cacheDelete( kind: CacheKind, key: string ): void {
	try {
		rmSync( entryPath( kind, key ), { force: true } );
	} catch {
		// Nothing to do: a stale entry will expire on its own.
	}
}

/**
 * Normalizes a URL for matching against an entry's site/API root, ignoring
 * an invalid value rather than throwing.
 * @param url The URL to normalize.
 * @return The normalized URL, or undefined when it isn't a valid URL.
 */
function safeNormalize( url: string ): string | undefined {
	try {
		return normalizeSiteUrl( url );
	} catch {
		return undefined;
	}
}

/**
 * {@link cacheSiteUrl}, returning undefined for an invalid URL instead of throwing.
 * @param url The site URL.
 * @return The cleaned URL, or undefined.
 */
function safeSiteUrl( url: string ): string | undefined {
	try {
		return cacheSiteUrl( url );
	} catch {
		return undefined;
	}
}

/**
 * Lists every entry file in the cache directory with its parsed contents
 * (unreadable or expired files are removed along the way).
 * @return The entries, each with its file path and size in bytes.
 */
function allEntries(): Array< {
	file: string;
	size: number;
	entry: CacheEntry;
} > {
	let names: string[];
	try {
		names = readdirSync( cacheDir() );
	} catch {
		return [];
	}
	const entries = [];
	for ( const name of names ) {
		const file = join( cacheDir(), name );
		if ( name.endsWith( '.tmp' ) ) {
			// A write that crashed before its rename; safe to drop when stale.
			try {
				if ( Date.now() - statSync( file ).mtimeMs > 60_000 ) {
					rmSync( file, { force: true } );
				}
			} catch {}
			continue;
		}
		if ( ! name.endsWith( '.json' ) ) {
			continue;
		}
		const entry = readEntry( file );
		if ( entry ) {
			let size = 0;
			try {
				size = statSync( file ).size;
			} catch {}
			entries.push( { file, size, entry } );
		}
	}
	return entries;
}

/**
 * Removes every entry, or only those belonging to one site — matched against
 * both the site URL an entry was stored under and the REST API root it
 * resolved to, so a site whose API lives on another host is still matched.
 * @param url The site (or API root) URL to clear, or undefined for everything.
 * @return How many entries were removed.
 */
export function cacheClear( url?: string ): number {
	const targetSite = url === undefined ? undefined : safeSiteUrl( url );
	const targetRoot = url === undefined ? undefined : safeNormalize( url );
	if ( url !== undefined && targetRoot === undefined ) {
		// Not a URL any entry could have been stored under.
		return 0;
	}
	let removed = 0;
	for ( const { file, entry } of allEntries() ) {
		if (
			url !== undefined &&
			safeSiteUrl( entry.siteUrl ) !== targetSite &&
			safeNormalize( entry.apiRoot ) !== targetRoot
		) {
			continue;
		}
		try {
			rmSync( file, { force: true } );
			removed++;
		} catch {
			// Locked or already gone: nothing more to do.
		}
	}
	if ( removed ) {
		log( `cleared ${ removed } entr${ removed === 1 ? 'y' : 'ies' }` );
	}
	return removed;
}

/**
 * Describes every fresh entry in the cache, for `wrapido cache list`.
 * @return One row per entry, sorted by site then kind.
 */
export function cacheList(): CacheListRow[] {
	return allEntries()
		.map( ( { size, entry } ) => ( {
			site: entry.siteUrl,
			api_root: entry.apiRoot,
			kind: entry.kind,
			age: formatAge( Date.now() - entry.storedAt ),
			size,
		} ) )
		.sort(
			( a, b ) =>
				a.site.localeCompare( b.site ) || a.kind.localeCompare( b.kind )
		);
}
