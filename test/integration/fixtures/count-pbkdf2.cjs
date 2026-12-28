/**
 * Preloaded with `--require` by an integration test: counts the CLI's
 * `pbkdf2Sync` calls (the credential store's key derivation) and prints the
 * count to stderr on exit.
 */
const crypto = require( 'node:crypto' );

const original = crypto.pbkdf2Sync;
let calls = 0;
crypto.pbkdf2Sync = function ( ...args ) {
	calls++;
	return original.apply( this, args );
};
// ESM `import { pbkdf2Sync } from 'node:crypto'` only sees the wrapper once
// the built-in's ESM exports are re-synced from its CommonJS ones.
require( 'node:module' ).syncBuiltinESMExports();
process.on( 'exit', () => {
	process.stderr.write( `pbkdf2Sync calls: ${ calls }\n` );
} );
