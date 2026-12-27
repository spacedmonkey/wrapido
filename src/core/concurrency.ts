/**
 * Maps `items` through an async `fn` with at most `limit` calls in flight at
 * once, resolving to the results in the same order as `items` (not completion
 * order). Rejects with the first rejection, like `Promise.all`.
 * @param items The inputs.
 * @param limit The most calls to run at the same time (at least 1).
 * @param fn    The async mapper; gets each item and its index.
 * @return The mapped results, in input order.
 */
export async function mapWithConcurrency< T, R >(
	items: readonly T[],
	limit: number,
	fn: ( item: T, index: number ) => Promise< R >
): Promise< R[] > {
	const results = new Array< R >( items.length );
	let next = 0;
	const worker = async () => {
		while ( next < items.length ) {
			const index = next++;
			results[ index ] = await fn( items[ index ] as T, index );
		}
	};
	await Promise.all(
		Array.from(
			{ length: Math.min( Math.max( 1, limit ), items.length ) },
			worker
		)
	);
	return results;
}
