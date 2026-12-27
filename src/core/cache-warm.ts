/**
 * Internal dependencies
 */
import { canSiteUseApplicationPasswords } from './auth/authorize.js';
import type { AuthProvider } from './auth/types.js';
import { isCacheEnabled } from './cache.js';
import { WpRestClient } from './client.js';
import { debugLog } from './debug.js';
import { loadIndex } from './indexer.js';

/**
 * Fills the lookup cache for a site right after `wrapido auth ... login/add`
 * stores a credential for it: fetches the site's REST index as that
 * credential and caches it under that user, so the first real command after
 * logging in doesn't have to. (The site's REST API root was already cached by
 * the discovery the auth command ran.)
 *
 * Best-effort and silent: never fails or adds output to the auth command.
 * Skipped under `--no-cache`, and on a plain-HTTP, non-loopback site where
 * sending the credential would be refused anyway.
 * @param siteUrl  The site URL the credential was stored for.
 * @param apiRoot  The site's REST API root.
 * @param provider The newly stored credential.
 * @param debug    Whether `--debug` is on.
 */
export async function warmSiteCache(
	siteUrl: string,
	apiRoot: string,
	provider: AuthProvider,
	debug: boolean
): Promise< void > {
	if ( ! isCacheEnabled() || ! canSiteUseApplicationPasswords( apiRoot ) ) {
		return;
	}
	try {
		await loadIndex( new WpRestClient( provider, debug ), apiRoot, {
			siteUrl,
			refresh: true,
		} );
	} catch ( error ) {
		if ( debug ) {
			debugLog(
				`cache: couldn't prefetch the index (${
					error instanceof Error ? error.message : String( error )
				})`
			);
		}
	}
}
