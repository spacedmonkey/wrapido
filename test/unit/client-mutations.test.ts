/**
 * External dependencies
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Internal dependencies
 */
import { WpRestClient } from '../../src/core/client.js';

/**
 * A JSON response.
 * @param status The HTTP status.
 * @param body   The JSON body.
 * @return The response.
 */
function json( status: number, body: unknown ): Response {
	return new Response( JSON.stringify( body ), {
		status,
		headers: { 'content-type': 'application/json' },
	} );
}

afterEach( () => {
	vi.unstubAllGlobals();
} );

describe( 'WpRestClient.possibleMutations', () => {
	it( 'ignores safe methods, even when they fail', async () => {
		const client = new WpRestClient();
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValueOnce( json( 200, {} ) )
				.mockRejectedValueOnce( new TypeError( 'fetch failed' ) )
		);
		await client.request( 'https://example.com/wp-json/' );
		await expect(
			client.request( 'https://example.com/wp-json/', {
				method: 'OPTIONS',
			} )
		).rejects.toThrow();
		expect( client.possibleMutations ).toBe( 0 );
	} );

	it( 'counts a successful state-changing request', async () => {
		const client = new WpRestClient();
		vi.stubGlobal( 'fetch', vi.fn().mockResolvedValue( json( 201, {} ) ) );
		await client.request( 'https://example.com/wp-json/wp/v2/posts', {
			method: 'POST',
			body: {},
		} );
		expect( client.possibleMutations ).toBe( 1 );
	} );

	it( 'counts one whose connection dropped, since it may have run', async () => {
		const client = new WpRestClient();
		vi.stubGlobal(
			'fetch',
			vi.fn().mockRejectedValue( new TypeError( 'fetch failed' ) )
		);
		await expect(
			client.request( 'https://example.com/wp-json/wp/v2/posts', {
				method: 'POST',
				body: {},
			} )
		).rejects.toThrow( 'fetch failed' );
		expect( client.possibleMutations ).toBe( 1 );
	} );

	it( 'counts a 5xx, which may have come after the change', async () => {
		const client = new WpRestClient();
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				json( 500, {
					code: 'internal_server_error',
					message: 'Boom',
					data: { status: 500 },
				} )
			)
		);
		await expect(
			client.request( 'https://example.com/wp-json/wp/v2/posts', {
				method: 'POST',
				body: {},
			} )
		).rejects.toThrow();
		expect( client.possibleMutations ).toBe( 1 );
	} );

	it( "doesn't count WordPress's up-front rejections, which run nothing", async () => {
		const client = new WpRestClient();
		for ( const code of [
			'rest_no_route',
			'rest_missing_callback_param',
			'rest_invalid_param',
		] ) {
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue(
					json( 400, {
						code,
						message: 'No',
						data: { status: 400 },
					} )
				)
			);
			await expect(
				client.request( 'https://example.com/wp-json/wp/v2/posts', {
					method: 'POST',
					body: {},
				} )
			).rejects.toThrow();
		}
		expect( client.possibleMutations ).toBe( 0 );
	} );

	it( 'counts a mutation marked from outside (a streamed upload)', () => {
		const client = new WpRestClient();
		client.markMutation();
		expect( client.possibleMutations ).toBe( 1 );
	} );
} );
