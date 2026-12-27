/**
 * External dependencies
 */
import { describe, expect, it } from 'vitest';

/**
 * Internal dependencies
 */
import { mapWithConcurrency } from '../../src/core/concurrency.js';

/**
 * Resolves after `ms` milliseconds.
 * @param ms The delay.
 * @return A promise that resolves after the delay.
 */
function sleep( ms: number ): Promise< void > {
	return new Promise( ( resolve ) => setTimeout( resolve, ms ) );
}

describe( 'mapWithConcurrency', () => {
	it( 'keeps input order even when later items finish first', async () => {
		const delays = [ 30, 5, 20, 1, 10 ];
		const result = await mapWithConcurrency( delays, 3, async ( ms, i ) => {
			await sleep( ms );
			return i;
		} );
		expect( result ).toEqual( [ 0, 1, 2, 3, 4 ] );
	} );

	it( 'never runs more than the limit at once', async () => {
		let running = 0;
		let peak = 0;
		await mapWithConcurrency(
			Array.from( { length: 12 }, ( _, i ) => i ),
			4,
			async () => {
				running++;
				peak = Math.max( peak, running );
				await sleep( 2 );
				running--;
			}
		);
		expect( peak ).toBe( 4 );
	} );

	it( 'handles an empty list and a limit below 1', async () => {
		expect( await mapWithConcurrency( [], 5, async () => 1 ) ).toEqual(
			[]
		);
		expect(
			await mapWithConcurrency( [ 1, 2 ], 0, async ( n ) => n * 2 )
		).toEqual( [ 2, 4 ] );
	} );

	it( 'rejects with the first error', async () => {
		await expect(
			mapWithConcurrency( [ 1, 2, 3 ], 2, async ( n ) => {
				if ( n === 2 ) {
					throw new Error( 'boom' );
				}
				return n;
			} )
		).rejects.toThrow( 'boom' );
	} );
} );
