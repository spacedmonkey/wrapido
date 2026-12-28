/**
 * External dependencies
 */
import { createRequire } from 'node:module';

/**
 * Loading every dependency at startup costs most of a command's CPU time
 * (`version` used to load ~390 module files). Dependencies that only some
 * commands need are loaded on first use instead: CommonJS packages through
 * this synchronous `require`, so call sites can stay synchronous, and
 * ESM-only packages through `await import()` at the point of use.
 */
const requireFromHere = createRequire( import.meta.url );

const loaded = new Map< string, unknown >();

/**
 * Synchronously loads a CommonJS dependency the first time it is needed.
 * @param name The package name (it must ship a CommonJS entry point).
 * @return The package's exports, memoised for the process.
 */
export function lazyRequire< T >( name: string ): T {
	if ( ! loaded.has( name ) ) {
		loaded.set( name, requireFromHere( name ) );
	}
	return loaded.get( name ) as T;
}
