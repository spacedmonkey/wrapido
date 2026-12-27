/**
 * WordPress dependencies
 */
import { addQueryArgs } from '@wordpress/url';

/**
 * Internal dependencies
 */
import type { WpRestClient, WpResponse } from './client.js';
import type { GlobalFlags } from '../types.js';

/** What following a create's `Location` produced (see {@link fetchCreatedLocation}). */
export type FollowedLocation =
	| { body: unknown; warning?: undefined }
	| { body?: undefined; warning: string }
	| undefined;

/**
 * After a `create`, fetches the 201 response's same-origin `Location` — the
 * canonical resource — without printing anything, so callers can fetch
 * several at once and still print any warning in their own order.
 * @param client   The REST client (carries auth).
 * @param apiRoot  The site's REST API root; Location must share its origin.
 * @param response The create request's response.
 * @param flags    Global CLI flags.
 * @return `{ body }` on success; `{ warning }` (the stderr line
 *         {@link followCreatedLocation} would print) if the GET failed and
 *         `--quiet` is off; `undefined` if there's nothing to follow, it's
 *         another origin, or it failed under `--quiet`.
 */
export async function fetchCreatedLocation(
	client: WpRestClient,
	apiRoot: string,
	response: WpResponse,
	flags: GlobalFlags
): Promise< FollowedLocation > {
	const location = response.headers.get( 'location' );
	if ( response.status !== 201 || ! location ) {
		return undefined;
	}
	try {
		const target = new URL( location, apiRoot );
		if ( target.origin !== new URL( apiRoot ).origin ) {
			return undefined;
		}
		// Only the user's own --context: not every route declares `edit`.
		const { body } = await client.request(
			flags.context
				? addQueryArgs( target.toString(), { context: flags.context } )
				: target.toString()
		);
		return { body };
	} catch ( error ) {
		if ( flags.quiet ) {
			return undefined;
		}
		// Server-controlled text: strip control chars before printing.
		const reason = (
			error instanceof Error ? error.message : String( error )
		).replace( /[\u0000-\u001f\u007f]/g, ' ' );
		return {
			warning: `Warning: created, but fetching the new item failed: ${ reason }\n`,
		};
	}
}

/**
 * Prints a {@link fetchCreatedLocation} result's warning, if any, and unwraps
 * it the way {@link followCreatedLocation} returns it.
 * @param followed What {@link fetchCreatedLocation} returned.
 * @return The fetched resource wrapped in `{ body }`, or `undefined`.
 */
export function settleFollowedLocation(
	followed: FollowedLocation
): { body: unknown } | undefined {
	if ( followed?.warning !== undefined ) {
		process.stderr.write( followed.warning );
		return undefined;
	}
	return followed ? { body: followed.body } : undefined;
}

/**
 * After a `create`, follows the 201 response's same-origin `Location` header
 * and returns that canonical resource instead of the POST body. Returns
 * `undefined` (caller keeps the POST response) if there's no Location, it's
 * another origin, or the GET fails (printing a warning unless `--quiet`).
 * @param client   The REST client (carries auth).
 * @param apiRoot  The site's REST API root; Location must share its origin.
 * @param response The create request's response.
 * @param flags    Global CLI flags.
 * @return The fetched resource wrapped in `{ body }`, or `undefined`.
 */
export async function followCreatedLocation(
	client: WpRestClient,
	apiRoot: string,
	response: WpResponse,
	flags: GlobalFlags
): Promise< { body: unknown } | undefined > {
	return settleFollowedLocation(
		await fetchCreatedLocation( client, apiRoot, response, flags )
	);
}
