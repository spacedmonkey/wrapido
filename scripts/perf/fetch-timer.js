/**
 * Preload for `scripts/perf/profile-site.js`: wraps the global `fetch` to
 * record every request's method, URL, status and time to first byte, then
 * appends one JSON line per process to the file named by `WRAPIDO_PERF_LOG`
 * on exit. Dev tooling only, never part of the published CLI.
 *
 * Usage: node --import ./scripts/perf/fetch-timer.js dist/cli.js ...
 */

/**
 * External dependencies
 */
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const logFile = process.env.WRAPIDO_PERF_LOG;
const requests = [];
const original = globalThis.fetch;

globalThis.fetch = async ( input, init = {} ) => {
	const start = performance.now();
	const response = await original( input, init );
	requests.push( {
		method: init.method ?? 'GET',
		url: String( input ),
		status: response.status,
		startMs: Math.round( start ),
		ttfbMs: Math.round( performance.now() - start ),
	} );
	return response;
};

process.on( 'exit', () => {
	if ( logFile ) {
		appendFileSync(
			logFile,
			JSON.stringify( {
				wallMs: Math.round( performance.now() ),
				requests,
			} ) + '\n'
		);
	}
} );
