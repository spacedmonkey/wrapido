/**
 * External dependencies
 */
import { describe, expect, it, vi } from 'vitest';

/**
 * Internal dependencies
 */
import { createProgressBar } from '../../src/ui.js';

describe( 'createProgressBar', () => {
	it( 'restores the terminal on Ctrl-C only while the bar is running', () => {
		const before = process.listenerCount( 'SIGINT' );
		const bar = createProgressBar( 'Working', 2, true );
		expect( process.listenerCount( 'SIGINT' ) ).toBe( before + 1 );
		bar.finish();
		expect( process.listenerCount( 'SIGINT' ) ).toBe( before );
	} );

	it( 'still prints lines (e.g. errors) when the bar is disabled, but drops notes', () => {
		const write = vi
			.spyOn( process.stderr, 'write' )
			.mockImplementation( () => true );
		try {
			const bar = createProgressBar( 'Working', 2, false );
			bar.log( 'a note' );
			bar.print( 'an error' );
			expect( write.mock.calls.map( ( [ text ] ) => text ) ).toEqual( [
				'an error\n',
			] );
		} finally {
			write.mockRestore();
		}
	} );
} );

describe( 'loadSpinnerLibrary', () => {
	/**
	 * A fresh copy of `ui.ts`, so `ora` starts out not loaded.
	 * @return The module.
	 */
	async function freshUi() {
		vi.resetModules();
		return import( '../../src/ui.js' );
	}

	it( 'refuses to guess ora output in human mode before ora is loaded', async () => {
		const ui = await freshUi();
		expect( () => ui.notice( 'a note', true ) ).toThrow( /Internal error/ );
		expect( () => ui.spinner( 'Working', true ) ).toThrow(
			/Internal error/
		);
		// Disabled output never needs ora.
		expect( () => ui.notice( 'a note', false ) ).not.toThrow();
		expect( ui.spinner( 'Working', false ) ).toBeUndefined();
	} );

	it( 'never needs ora in agent mode', async () => {
		vi.stubEnv( 'WRAPIDO_AGENT', '1' );
		const write = vi
			.spyOn( process.stderr, 'write' )
			.mockImplementation( () => true );
		try {
			const ui = await freshUi();
			ui.notice( 'a note', true );
			expect( ui.spinner( 'Working', true ) ).toBeUndefined();
			expect( write.mock.calls.map( ( [ text ] ) => text ) ).toEqual( [
				'a note\n',
			] );
		} finally {
			write.mockRestore();
			vi.unstubAllEnvs();
		}
	} );

	it( 'prints notices through ora once loaded', async () => {
		const write = vi
			.spyOn( process.stderr, 'write' )
			.mockImplementation( () => true );
		try {
			const ui = await freshUi();
			await ui.loadSpinnerLibrary();
			ui.notice( 'a note', true );
			expect(
				write.mock.calls
					.map( ( [ text ] ) => String( text ) )
					.join( '' )
			).toContain( 'a note' );
		} finally {
			write.mockRestore();
		}
	} );
} );
