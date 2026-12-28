/**
 * External dependencies
 */
import { inspect } from 'node:util';

/**
 * Internal dependencies
 */
import { CliError } from './errors.js';
import { lazyRequire } from './lazy.js';
import type { OutputFormat } from '../types.js';
import { agentMode, pc } from '../ui.js';

export interface FormatOptions {
	format: OutputFormat;
	fields?: string;
	field?: string;
	color: boolean;
	/** Set false to never truncate table cells (e.g. `auth list` URLs users copy). */
	truncate?: boolean;
}

/**
 * Reads a dot-separated key path out of a nested object, for `--field`.
 * @param row  The object to read from.
 * @param path A dot-separated key path (e.g. `meta.foo`).
 * @return The value at `path`, or undefined if any segment is missing.
 */
function getByPath( row: Record< string, unknown >, path: string ): unknown {
	return path.split( '.' ).reduce< unknown >( ( acc, key ) => {
		if ( acc && typeof acc === 'object' ) {
			return ( acc as Record< string, unknown > )[ key ];
		}
		return undefined;
	}, row );
}

/**
 * Normalizes a response body to an array of row objects, whether the API
 * returned a collection, a single item, or something un-iterable.
 * @param data The raw response body.
 * @return `data` as an array of objects.
 */
function asArray( data: unknown ): Record< string, unknown >[] {
	if ( Array.isArray( data ) ) {
		return data as Record< string, unknown >[];
	}
	if ( data && typeof data === 'object' ) {
		return [ data as Record< string, unknown > ];
	}
	return [];
}

/** `flat`'s `flatten` (ESM-only, so loaded with `await import()`). */
type Flatten = typeof import( 'flat' ).flatten;

/**
 * Loads `flat`'s `flatten` the first time table/csv output needs it.
 * @return The `flatten` function.
 */
async function loadFlatten(): Promise< Flatten > {
	return ( await import( 'flat' ) ).flatten;
}

/**
 * Dot-flattens a row and, if `--fields` was given, picks just those flattened
 * keys — used for table/csv output, whose columns must be flat.
 * @param flatten `flat`'s `flatten` (see {@link loadFlatten}).
 * @param row     The row to flatten and filter.
 * @param fields  The `--fields` list, or undefined to keep every column.
 * @param nested  Fall back to the un-flattened value for a key naming a nested object (table only; csv can't hold one).
 * @return The flattened (and possibly filtered) row.
 */
function selectFields(
	flatten: Flatten,
	row: Record< string, unknown >,
	fields: string[] | undefined,
	nested = false
): Record< string, unknown > {
	const flat = flatten<
		Record< string, unknown >,
		Record< string, unknown >
	>( row, { safe: true } );
	if ( ! fields || fields.length === 0 ) {
		return flat;
	}
	const picked: Record< string, unknown > = {};
	for ( const key of fields ) {
		picked[ key ] =
			key in flat || ! nested ? flat[ key ] : getByPath( row, key );
	}
	return picked;
}

/**
 * The `table` package rejects cell strings containing certain control characters
 * (tabs, carriage returns, etc.) - WP fields like content/excerpt HTML routinely
 * contain these, so strip them for table output (other formats keep raw values).
 * Newlines (code point 10) are left intact since `table` renders multi-line cells fine.
 * @param value The raw cell string.
 * @return `value` with disallowed control characters removed.
 */
function sanitizeForTable( value: string ): string {
	// Code points below 32 are single UTF-16 code units, never half of a
	// surrogate pair, so plain (non-`u`) regexes remove exactly them.
	return value
		.replace( /\r\n?/g, '\n' )
		.replace( /[\u0000-\u0009\u000B-\u001F]/g, '' );
}

/**
 * Truncation helper for table cells: when `text` is longer than `limit` code
 * points, returns its first `keep` code points; otherwise undefined. Walks
 * only as far as it needs to, rather than splitting a whole (possibly huge)
 * post body into an array of code points to count them.
 * @param text  The cell text.
 * @param limit The longest the cell may be, in code points.
 * @param keep  How many code points to keep when it's longer (at most `limit`).
 * @return The kept prefix, or undefined when `text` fits.
 */
function truncatedPrefix(
	text: string,
	limit: number,
	keep: number
): string | undefined {
	// Code points never outnumber UTF-16 code units.
	if ( text.length <= limit ) {
		return undefined;
	}
	let count = 0;
	let offset = 0;
	let cut = 0;
	for ( const char of text ) {
		if ( count === keep ) {
			cut = offset;
		}
		count++;
		if ( count > limit ) {
			return text.slice( 0, cut );
		}
		offset += char.length;
	}
	return undefined;
}

/** Default longest cell (in characters) a table shows before truncating with an ellipsis. */
const DEFAULT_TRUNCATE_LENGTH = 50;

let truncateLength = DEFAULT_TRUNCATE_LENGTH;

/**
 * Sets the table-cell truncation length for the process (`--truncate-length`).
 * @param length Max characters a cell shows before truncating; 0 disables truncation entirely.
 */
export function setTruncateLength( length: number ): void {
	truncateLength = length;
}

/**
 * Renders a single table cell value as one sanitized, truncated line. An
 * object/array is JSON-stringified rather than shown as a bare placeholder,
 * truncated to the same length as any other cell, but ending in `...}`/`...]`
 * so it still reads as the right kind of value.
 * @param value    The raw field value.
 * @param truncate Whether this cell participates in truncation at all (a caller
 *                 like `auth list` opts specific fields out regardless of length).
 * @return The cell's display string.
 */
function stringifyCell( value: unknown, truncate: boolean ): string {
	if ( value === undefined ) {
		return '';
	}
	if ( value === null ) {
		return 'null';
	}
	// 0 means "no limit" (--truncate-length=0), same as a caller opting out.
	const limit = truncate ? truncateLength : 0;
	if ( typeof value === 'object' ) {
		const json = JSON.stringify( value );
		const closer = Array.isArray( value ) ? '...]' : '...}';
		// Truncation counts code points, so emoji aren't split mid-surrogate.
		const head =
			limit > 0
				? truncatedPrefix(
						json,
						limit,
						Math.max( 0, limit - closer.length )
					)
				: undefined;
		return head === undefined ? json : `${ head }${ closer }`;
	}
	const text = sanitizeForTable( String( value ) )
		.replace( /\s+/g, ' ' )
		.trim();
	// Truncation counts code points, so emoji aren't split mid-surrogate.
	const head =
		limit > 0
			? truncatedPrefix( text, limit, Math.max( 0, limit - 1 ) )
			: undefined;
	return head === undefined ? text : `${ head }…`;
}

/** Path segments never followed when rebuilding a nested `--fields` pick. */
const UNSAFE_KEYS = [ '__proto__', 'constructor', 'prototype' ];

/**
 * Picks top-level keys only, preserving nested structure (unlike selectFields' dot-flattening used for table/csv columns).
 * @param row    The row to filter.
 * @param fields The top-level keys to keep.
 * @return A copy of `row` containing only `fields`.
 */
function pickTopLevel(
	row: Record< string, unknown >,
	fields: string[]
): Record< string, unknown > {
	const picked: Record< string, unknown > = {};
	for ( const key of fields ) {
		// A literal key (even one containing dots, like a meta key) wins.
		if ( UNSAFE_KEYS.includes( key ) ) {
			continue;
		}
		if ( Object.hasOwn( row, key ) || ! key.includes( '.' ) ) {
			picked[ key ] = row[ key ];
			continue;
		}
		const parts = key.split( '.' );
		if ( parts.some( ( part ) => UNSAFE_KEYS.includes( part ) ) ) {
			continue;
		}
		const value = getByPath( row, key );
		if ( value === undefined ) {
			continue;
		}
		// Dotted path: keep the nesting (`title.rendered` -> {title:{rendered}}).
		let target = picked;
		for ( const part of parts.slice( 0, -1 ) ) {
			const next = target[ part ];
			target[ part ] = next && typeof next === 'object' ? next : {};
			target = target[ part ] as Record< string, unknown >;
		}
		target[ parts[ parts.length - 1 ] as string ] = value;
	}
	return picked;
}

/**
 * Removes HAL noise (`_links`, `_embedded`) from a response, recursively.
 * Agent mode only, and only when `--fields` isn't naming keys explicitly.
 * @param value Any parsed response value.
 * @return `value` without `_links`/`_embedded` keys.
 */
function stripLinks( value: unknown ): unknown {
	if ( Array.isArray( value ) ) {
		return value.map( stripLinks );
	}
	if ( value && typeof value === 'object' ) {
		return Object.fromEntries(
			Object.entries( value )
				.filter(
					( [ key ] ) => key !== '_links' && key !== '_embedded'
				)
				.map( ( [ key, item ] ) => [ key, stripLinks( item ) ] )
		);
	}
	return value;
}

/**
 * Applies --fields to json/yaml/raw output while preserving the original array-vs-object shape.
 * @param data   The response body (an array, an object, or a scalar).
 * @param fields The `--fields` list, or undefined to leave `data` untouched.
 * @return `data` filtered to `fields`, in its original shape.
 */
function applyTopLevelFields(
	data: unknown,
	fields: string[] | undefined
): unknown {
	if ( ! fields ) {
		return agentMode() ? stripLinks( data ) : data;
	}
	if ( Array.isArray( data ) ) {
		return data.map( ( row ) =>
			row && typeof row === 'object'
				? pickTopLevel( row as Record< string, unknown >, fields )
				: row
		);
	}
	if ( data && typeof data === 'object' ) {
		return pickTopLevel( data as Record< string, unknown >, fields );
	}
	return data;
}

/**
 * Text made only of characters that the `table` package renders exactly one
 * column wide, with no wrapping, escaping or width quirks: printable ASCII,
 * Latin-1 and Latin Extended-A/B (`U+00A0`–`U+024F`), and General Punctuation
 * dashes, quotes, bullets and the like (`U+2010`–`U+2027`, `U+2030`–`U+205E`).
 * `formatter.test.ts` re-verifies every one of these characters against the
 * real `table`, so an upgrade that changes how it measures them fails there.
 */
const SINGLE_WIDTH_TEXT =
	/^[\u0020-\u007E\u00A0-\u024F\u2010-\u2027\u2030-\u205E]*$/;

/**
 * Renders the table `formatOutput` would get from the `table` package, for
 * the common case where every cell is {@link SINGLE_WIDTH_TEXT}: each cell's
 * width is then just its length, so the layout needs no measuring, wrapping
 * or slicing — which is most of what `table` spends its time on (it wraps
 * every cell with `slice-ansi`, ~0.5ms per row of a typical post listing).
 * Anything else (wide CJK, emoji, combining marks, …) is left to `table`.
 * Exported only for `formatter.test.ts`'s equivalence tests.
 * @internal
 * @param columns The plain column names (they set the header's width).
 * @param header  The header cells as displayed (bold when colour is on).
 * @param body    The data rows, one display string per column.
 * @return The rendered table, or undefined when `table` must render it.
 */
export function renderSingleWidthTable(
	columns: string[],
	header: string[],
	body: string[][]
): string | undefined {
	const rows = [ columns, ...body ];
	if (
		columns.length === 0 ||
		header.length !== columns.length ||
		! rows.every(
			( row ) =>
				row.length === columns.length &&
				row.every( ( cell ) => SINGLE_WIDTH_TEXT.test( cell ) )
		)
	) {
		return undefined;
	}
	const widths = columns.map( () => 0 );
	for ( const row of rows ) {
		row.forEach( ( cell, c ) => {
			widths[ c ] = Math.max( widths[ c ] as number, cell.length );
		} );
	}
	const rule = `+${ widths.map( ( w ) => '-'.repeat( w + 2 ) ).join( '+' ) }+`;
	const line = ( cells: string[], plain: string[] ) =>
		`| ${ cells
			.map(
				( cell, c ) =>
					cell +
					' '.repeat(
						( widths[ c ] as number ) -
							( plain[ c ] as string ).length
					)
			)
			.join( ' | ' ) } |`;
	// Rules above the header, below it, and at the bottom (the last two are
	// one line when there are no data rows), as formatOutput's
	// `drawHorizontalLine` asks `table` for.
	const lines = [ rule, line( header, columns ), rule ];
	if ( body.length > 0 ) {
		lines.push( ...body.map( ( row ) => line( row, row ) ), rule );
	}
	return `${ lines.join( '\n' ) }\n`;
}

/**
 * Renders a REST API response body per `--format` (table/json/csv/yaml/ids/count/raw),
 * applying `--fields`/`--field` selection along the way.
 * @param data    The parsed response body to render.
 * @param options Output format, field selection, and color settings.
 * @return The rendered output string.
 */
export async function formatOutput(
	data: unknown,
	options: FormatOptions
): Promise< string > {
	const fields = options.fields
		? options.fields
				.split( ',' )
				.map( ( f ) => f.trim() )
				.filter( Boolean )
		: undefined;

	if ( options.field ) {
		const rows = asArray( data );
		const values = rows.map( ( row ) =>
			getByPath( row, options.field as string )
		);
		const result = Array.isArray( data ) ? values : values[ 0 ];
		return typeof result === 'string'
			? result
			: JSON.stringify( result, null, agentMode() ? undefined : 2 );
	}

	switch ( options.format ) {
		case 'json':
			return JSON.stringify(
				applyTopLevelFields( data, fields ),
				null,
				agentMode() ? undefined : 2
			);

		case 'yaml':
			return lazyRequire< typeof import( 'yaml' ) >( 'yaml' ).stringify(
				applyTopLevelFields( data, fields )
			);

		case 'raw':
			return inspect( applyTopLevelFields( data, fields ), {
				colors: options.color,
				depth: null,
				compact: false,
			} );

		case 'ids': {
			const rows = asArray( data );
			return rows.map( ( row ) => row.id ).join( ' ' );
		}

		case 'count': {
			const rows = asArray( data );
			return String( rows.length );
		}

		case 'csv': {
			const flatten = await loadFlatten();
			const rows = asArray( data ).map( ( row ) =>
				selectFields( flatten, row, fields )
			);
			if ( rows.length === 0 ) {
				return '';
			}
			// Keys are already flattened via selectFields (using `flat`), so tell
			// json-2-csv not to re-escape the literal dots in those header names.
			const { json2csv } =
				lazyRequire< typeof import( 'json-2-csv' ) >( 'json-2-csv' );
			return await json2csv( rows, {
				escapeHeaderNestedDots: false,
				expandNestedObjects: false,
			} );
		}

		case 'table': {
			// Without --fields keep rows nested (top-level columns only) so a
			// nested object/array renders as one JSON cell; --fields flattens
			// for dotted paths.
			const flatten = fields ? await loadFlatten() : undefined;
			const rows = asArray( data ).map( ( row ) =>
				flatten ? selectFields( flatten, row, fields, true ) : row
			);
			if ( rows.length === 0 ) {
				return options.color ? pc.dim( 'No results.' ) : 'No results.';
			}
			const columns = fields ?? [
				...new Set( rows.flatMap( ( row ) => Object.keys( row ) ) ),
			];
			const header = options.color
				? columns.map( ( c ) => pc.bold( c ) )
				: columns;
			const body = rows.map( ( row ) =>
				columns.map( ( c ) =>
					stringifyCell( row[ c ], options.truncate !== false )
				)
			);
			const simple = renderSingleWidthTable( columns, header, body );
			if ( simple !== undefined ) {
				return simple;
			}
			// WP-CLI's own tables use a plain ASCII +/-/| border with rules only
			// around the header (not between every data row) — match that look
			// instead of the `table` package's default Unicode box-drawing style.
			// `ramac`'s mid-table join line uses "|" at the corners (meant for a
			// separator between data rows); override it to "+" to match the
			// header-separator look WP-CLI actually uses.
			const { table: renderTable, getBorderCharacters } =
				lazyRequire< typeof import( 'table' ) >( 'table' );
			return renderTable( [ header, ...body ], {
				border: {
					...getBorderCharacters( 'ramac' ),
					joinLeft: '+',
					joinRight: '+',
					joinJoin: '+',
				},
				drawHorizontalLine: ( index, size ) =>
					index === 0 || index === 1 || index === size,
			} );
		}

		default:
			throw new CliError(
				`Unknown --format value: ${ String( options.format ) }`
			);
	}
}
