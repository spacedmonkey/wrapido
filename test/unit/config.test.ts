/**
 * External dependencies
 */
import Conf from 'conf';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Internal dependencies
 */
import { CliError } from '../../src/core/errors.js';

// `conf`'s store is created once at module load time, keyed off
// `WRAPIDO_CONFIG_DIR` — so it has to be pointed at a scratch directory *before*
// `../../src/config.js` is ever imported, and a static `import` would
// otherwise run before this file's own top-level code does. A dynamic
// `import()` inside `beforeAll`, after setting the env var, is what makes
// this test suite isolated from whatever real config file already exists on
// the machine running it (a pre-existing gap this suite also closes for the
// `wrapido config get` integration tests, which read the real one).
let configModule: typeof import( '../../src/config.js' );
let tempDir: string;
const originalConfigDir = process.env.WRAPIDO_CONFIG_DIR;

beforeAll( async () => {
	tempDir = mkdtempSync( join( tmpdir(), 'wrapido-config-test-' ) );
	process.env.WRAPIDO_CONFIG_DIR = tempDir;
	configModule = await import( '../../src/config.js' );
	// Tests write the store directly, as `auth`/`config` do once `cli.ts` has
	// opened it for writing.
	await configModule.loadConfStore();
} );

/**
 * Imports a fresh copy of `config.ts` against `dir`, the way a new CLI
 * process would open it (`configDir` is read once, at import time).
 * @param dir The `WRAPIDO_CONFIG_DIR` to use.
 * @return The fresh module.
 */
async function freshConfigModule(
	dir: string
): Promise< typeof import( '../../src/config.js' ) > {
	const previous = process.env.WRAPIDO_CONFIG_DIR;
	process.env.WRAPIDO_CONFIG_DIR = dir;
	try {
		vi.resetModules();
		return await import( '../../src/config.js' );
	} finally {
		process.env.WRAPIDO_CONFIG_DIR = previous;
	}
}

afterAll( () => {
	rmSync( tempDir, { recursive: true, force: true } );
	// Restore rather than just delete — a WRAPIDO_CONFIG_DIR set in the
	// environment this test runs in (uncommon, but possible) shouldn't be
	// wiped out for whatever runs after this file in the same process.
	if ( originalConfigDir === undefined ) {
		delete process.env.WRAPIDO_CONFIG_DIR;
	} else {
		process.env.WRAPIDO_CONFIG_DIR = originalConfigDir;
	}
} );

describe( 'normalizeSiteUrl', () => {
	it( 'strips a trailing slash', () => {
		expect( configModule.normalizeSiteUrl( 'https://example.com/' ) ).toBe(
			'https://example.com'
		);
	} );

	it( 'adds https:// when no protocol is given', () => {
		expect( configModule.normalizeSiteUrl( 'example.com' ) ).toBe(
			'https://example.com'
		);
	} );

	it( 'treats the same site with or without a trailing slash as the same key', () => {
		expect( configModule.normalizeSiteUrl( 'https://example.com' ) ).toBe(
			configModule.normalizeSiteUrl( 'https://example.com/' )
		);
	} );

	it( 'punycode-encodes a non-ASCII hostname', () => {
		expect(
			configModule.normalizeSiteUrl( 'https://münchen.example' )
		).toBe( 'https://xn--mnchen-3ya.example' );
	} );

	it( 'throws a CliError, not a raw URL error, for an unparseable url', () => {
		expect( () => configModule.normalizeSiteUrl( ' ' ) ).toThrow(
			CliError
		);
	} );
} );

describe( 'site credentials: application-passwords', () => {
	it( 'round-trips a stored credential', () => {
		configModule.setSiteCredential(
			'https://one.example.com',
			'application-passwords',
			{
				username: 'admin',
				password: 'xxxx-xxxx-xxxx-xxxx',
				authMethod: 'application-password',
			}
		);
		expect(
			configModule.getSiteCredential(
				'https://one.example.com/',
				'application-passwords'
			)
		).toEqual( {
			username: 'admin',
			password: 'xxxx-xxxx-xxxx-xxxx',
			authMethod: 'application-password',
		} );
	} );

	it( 'lists stored credentials without leaking passwords', () => {
		configModule.setSiteCredential(
			'https://two.example.com',
			'application-passwords',
			{
				username: 'editor',
				password: 'super-secret',
				authMethod: 'password',
			}
		);
		const sites = configModule.listSiteCredentials();
		const entry = sites.find(
			( site ) => site.url === 'https://two.example.com'
		);
		expect( entry ).toEqual( {
			url: 'https://two.example.com',
			authType: 'application-passwords',
			username: 'editor',
			authMethod: 'password',
		} );
		expect( JSON.stringify( sites ) ).not.toContain( 'super-secret' );
	} );

	it( 'removes a stored credential', () => {
		configModule.setSiteCredential(
			'https://three.example.com',
			'application-passwords',
			{
				username: 'admin',
				password: 'pw',
				authMethod: 'password',
			}
		);
		expect(
			configModule.removeSiteCredential(
				'https://three.example.com',
				'application-passwords'
			)
		).toBe( true );
		expect(
			configModule.getSiteCredential(
				'https://three.example.com',
				'application-passwords'
			)
		).toBeUndefined();
	} );

	it( 'reports false when removing a credential that was never stored', () => {
		expect(
			configModule.removeSiteCredential(
				'https://never-stored.example.com',
				'application-passwords'
			)
		).toBe( false );
	} );
} );

describe( 'site credentials: uuid', () => {
	it( 'round-trips the uuid field through setSiteCredential/getSiteCredential', () => {
		configModule.setSiteCredential(
			'https://uuid.example.com',
			'application-passwords',
			{
				username: 'admin',
				password: 'xxxx-xxxx-xxxx-xxxx',
				authMethod: 'application-password',
				uuid: 'abc-123-uuid',
			}
		);
		expect(
			configModule.getSiteCredential(
				'https://uuid.example.com',
				'application-passwords'
			)
		).toEqual( {
			username: 'admin',
			password: 'xxxx-xxxx-xxxx-xxxx',
			authMethod: 'application-password',
			uuid: 'abc-123-uuid',
		} );
	} );

	it( 'does not include uuid in listSiteCredentials, even when stored', () => {
		configModule.setSiteCredential(
			'https://uuid-list.example.com',
			'application-passwords',
			{
				username: 'admin',
				password: 'xxxx-xxxx-xxxx-xxxx',
				authMethod: 'application-password',
				uuid: 'should-not-leak',
			}
		);
		const entry = configModule
			.listSiteCredentials()
			.find( ( site ) => site.url === 'https://uuid-list.example.com' );
		expect( entry ).toEqual( {
			url: 'https://uuid-list.example.com',
			authType: 'application-passwords',
			username: 'admin',
			authMethod: 'application-password',
		} );
		expect( entry ).not.toHaveProperty( 'uuid' );
	} );
} );

describe( 'site credentials: oauth2', () => {
	it( 'round-trips a stored credential', () => {
		configModule.setSiteCredential(
			'https://oauth2.example.com',
			'oauth2',
			{
				accessToken: 'token-abc',
				clientId: 'client-123',
				grantType: 'authorization_code',
				tokenType: 'bearer',
			}
		);
		expect(
			configModule.getSiteCredential(
				'https://oauth2.example.com/',
				'oauth2'
			)
		).toEqual( {
			accessToken: 'token-abc',
			clientId: 'client-123',
			grantType: 'authorization_code',
			tokenType: 'bearer',
		} );
	} );

	it( 'lists stored oauth2 credentials without leaking the access token', () => {
		configModule.setSiteCredential(
			'https://oauth2-list.example.com',
			'oauth2',
			{
				accessToken: 'should-not-leak',
				clientId: 'client-456',
				grantType: 'client_credentials',
				tokenType: 'bearer',
			}
		);
		const sites = configModule.listSiteCredentials();
		const entry = sites.find(
			( site ) => site.url === 'https://oauth2-list.example.com'
		);
		expect( entry ).toEqual( {
			url: 'https://oauth2-list.example.com',
			authType: 'oauth2',
			clientId: 'client-456',
			grantType: 'client_credentials',
		} );
		expect( JSON.stringify( sites ) ).not.toContain( 'should-not-leak' );
	} );

	it( 'removes a stored oauth2 credential', () => {
		configModule.setSiteCredential(
			'https://oauth2-remove.example.com',
			'oauth2',
			{
				accessToken: 'token-xyz',
				clientId: 'client-789',
				grantType: 'client_credentials',
				tokenType: 'bearer',
			}
		);
		expect(
			configModule.removeSiteCredential(
				'https://oauth2-remove.example.com',
				'oauth2'
			)
		).toBe( true );
		expect(
			configModule.getSiteCredential(
				'https://oauth2-remove.example.com',
				'oauth2'
			)
		).toBeUndefined();
	} );

	it( 'reports false when removing an oauth2 credential that was never stored', () => {
		expect(
			configModule.removeSiteCredential(
				'https://oauth2-never-stored.example.com',
				'oauth2'
			)
		).toBe( false );
	} );

	it( 'round-trips a personal_token credential with no clientId', () => {
		configModule.setSiteCredential(
			'https://oauth2-personal.example.com',
			'oauth2',
			{
				accessToken: 'personal-token-abc',
				grantType: 'personal_token',
				tokenType: 'bearer',
			}
		);
		expect(
			configModule.getSiteCredential(
				'https://oauth2-personal.example.com',
				'oauth2'
			)
		).toEqual( {
			accessToken: 'personal-token-abc',
			grantType: 'personal_token',
			tokenType: 'bearer',
		} );

		const sites = configModule.listSiteCredentials();
		const entry = sites.find(
			( site ) => site.url === 'https://oauth2-personal.example.com'
		);
		expect( entry ).toEqual( {
			url: 'https://oauth2-personal.example.com',
			authType: 'oauth2',
			clientId: undefined,
			grantType: 'personal_token',
		} );
		expect( JSON.stringify( sites ) ).not.toContain( 'personal-token-abc' );
	} );
} );

describe( 'site credentials: cross-type isolation', () => {
	const url = 'https://both-types.example.com';

	it( 'setting an oauth2 credential does not disturb an existing application-passwords one for the same site', () => {
		configModule.setSiteCredential( url, 'application-passwords', {
			username: 'admin',
			password: 'app-pw',
			authMethod: 'application-password',
		} );
		configModule.setSiteCredential( url, 'oauth2', {
			accessToken: 'token-both',
			clientId: 'client-both',
			grantType: 'authorization_code',
			tokenType: 'bearer',
		} );

		expect(
			configModule.getSiteCredential( url, 'application-passwords' )
		).toEqual( {
			username: 'admin',
			password: 'app-pw',
			authMethod: 'application-password',
		} );
		expect( configModule.getSiteCredential( url, 'oauth2' ) ).toEqual( {
			accessToken: 'token-both',
			clientId: 'client-both',
			grantType: 'authorization_code',
			tokenType: 'bearer',
		} );
	} );

	it( 'removing one type leaves the other type stored for the same site untouched', () => {
		expect(
			configModule.removeSiteCredential( url, 'application-passwords' )
		).toBe( true );

		expect(
			configModule.getSiteCredential( url, 'application-passwords' )
		).toBeUndefined();
		expect( configModule.getSiteCredential( url, 'oauth2' ) ).toEqual( {
			accessToken: 'token-both',
			clientId: 'client-both',
			grantType: 'authorization_code',
			tokenType: 'bearer',
		} );
	} );
} );

describe( 'legacy sites shape migration', () => {
	it( 'reads a pre-multi-auth-type flat sites entry as an application-passwords credential', async () => {
		const legacyUrl = 'https://legacy.example.com';

		// Writes the OLD flat shape directly on disk, bypassing
		// `setSiteCredential` (which only ever writes the new nested shape) —
		// a second `Conf` instance pointed at the same file/key simulates what
		// a pre-multi-auth-type version of this tool would have written.
		const configDir = dirname( configModule.configFilePath() );
		const encryptionKey = readFileSync(
			join( configDir, 'credential-key' ),
			'utf8'
		).trim();
		const rawStore = new Conf< { sites?: Record< string, unknown > } >( {
			projectName: 'wrapido',
			cwd: configDir,
			configName: basename( configModule.configFilePath(), '.json' ),
			encryptionKey,
		} );
		const existingSites = rawStore.get( 'sites' ) ?? {};
		rawStore.set( 'sites', {
			...existingSites,
			[ legacyUrl ]: {
				username: 'legacy-admin',
				password: 'legacy-pw',
				authMethod: 'application-password',
				uuid: 'legacy-uuid',
			},
		} );

		// A new process reads what the older version left on disk.
		const fresh = await freshConfigModule( configDir );
		await fresh.prepareConfigStore();
		expect(
			fresh.getSiteCredential( legacyUrl, 'application-passwords' )
		).toEqual( {
			username: 'legacy-admin',
			password: 'legacy-pw',
			authMethod: 'application-password',
			uuid: 'legacy-uuid',
		} );
		expect(
			fresh.getSiteCredential( legacyUrl, 'oauth2' )
		).toBeUndefined();
	} );
} );

describe( 'encryption key file', () => {
	it( 'persists a non-empty key file alongside the config file', () => {
		const keyFilePath = join(
			dirname( configModule.configFilePath() ),
			'credential-key'
		);
		expect( existsSync( keyFilePath ) ).toBe( true );
		const key = readFileSync( keyFilePath, 'utf8' ).trim();
		expect( key.length ).toBeGreaterThan( 0 );
	} );
} );

describe( 'rotateEncryptionKey', () => {
	it( 'changes the on-disk key file and still reads back identical data afterward', () => {
		const keyFilePath = join(
			dirname( configModule.configFilePath() ),
			'credential-key'
		);

		configModule.setDefaults( {
			url: 'https://rotate.example.com',
			username: 'rotate-user',
		} );
		configModule.setSiteCredential(
			'https://rotate-site.example.com',
			'application-passwords',
			{
				username: 'rotate-admin',
				password: 'rotate-pw',
				authMethod: 'application-password',
				uuid: 'rotate-uuid',
			}
		);

		const keyBefore = readFileSync( keyFilePath, 'utf8' );

		configModule.rotateEncryptionKey();

		const keyAfter = readFileSync( keyFilePath, 'utf8' );
		expect( keyAfter ).not.toBe( keyBefore );

		expect( configModule.getDefaultUrl() ).toBe(
			'https://rotate.example.com'
		);
		expect( configModule.getDefaultUsername() ).toBe( 'rotate-user' );
		expect(
			configModule.getSiteCredential(
				'https://rotate-site.example.com',
				'application-passwords'
			)
		).toEqual( {
			username: 'rotate-admin',
			password: 'rotate-pw',
			authMethod: 'application-password',
			uuid: 'rotate-uuid',
		} );
	} );
} );

describe( 'clearDefaults', () => {
	it( 'clears only the default url/username, not stored site credentials', () => {
		configModule.setDefaults( {
			url: 'https://default.example.com',
			username: 'admin',
		} );
		configModule.setSiteCredential(
			'https://kept.example.com',
			'application-passwords',
			{
				username: 'admin',
				password: 'pw',
				authMethod: 'password',
			}
		);

		configModule.clearDefaults();

		expect( configModule.getDefaultUrl() ).toBeUndefined();
		expect( configModule.getDefaultUsername() ).toBeUndefined();
		expect(
			configModule.getSiteCredential(
				'https://kept.example.com',
				'application-passwords'
			)
		).toBeDefined();
	} );
} );

describe( 'reading the store without conf', () => {
	const scratch: string[] = [];
	afterAll( () => {
		for ( const dir of scratch ) {
			rmSync( dir, { recursive: true, force: true } );
		}
	} );

	/**
	 * A scratch config directory holding a store written by real `conf`.
	 * @return The directory.
	 */
	async function storeWrittenByConf(): Promise< string > {
		const dir = mkdtempSync( join( tmpdir(), 'wrapido-fast-read-' ) );
		scratch.push( dir );
		const writer = await freshConfigModule( dir );
		await writer.loadConfStore();
		writer.setDefaults( {
			url: 'https://default.example',
			username: 'me',
		} );
		writer.setSiteCredential(
			'https://site.example',
			'application-passwords',
			{
				username: 'admin',
				password: 'aaaa bbbb',
				authMethod: 'application-password',
				uuid: 'u-1',
			}
		);
		writer.setSiteCredential( 'https://site.example', 'oauth2', {
			accessToken: 'token',
			grantType: 'personal_token',
			tokenType: 'bearer',
		} );
		return dir;
	}

	/**
	 * Everything a read-only command can read from a store.
	 * @param module The config module to read through.
	 * @return The values.
	 */
	function readAll( module: typeof import( '../../src/config.js' ) ) {
		return {
			url: module.getDefaultUrl(),
			username: module.getDefaultUsername(),
			appPasswords: module.getSiteCredential(
				'https://site.example',
				'application-passwords'
			),
			oauth2: module.getSiteCredential(
				'https://site.example',
				'oauth2'
			),
			rows: module.listSiteCredentials(),
		};
	}

	/**
	 * Copies a config directory, so two modules can open identical stores.
	 * @param dir The directory to copy.
	 * @return The copy.
	 */
	function copyOf( dir: string ): string {
		const copy = mkdtempSync( join( tmpdir(), 'wrapido-fast-read-' ) );
		scratch.push( copy );
		cpSync( dir, copy, { recursive: true } );
		return copy;
	}

	/**
	 * Opens a store both ways — the read-only path and the full `conf`
	 * path — and returns what each read and printed.
	 * @param dir The config directory (copied, so neither run sees the other's recovery).
	 * @return The reads and stderr output of each path.
	 */
	async function readBothWays( dir: string ) {
		const results = [];
		for ( const open of [
			'prepareConfigStore',
			'loadConfStore',
		] as const ) {
			const copy = copyOf( dir );
			const write = vi
				.spyOn( process.stderr, 'write' )
				.mockImplementation( () => true );
			try {
				const module = await freshConfigModule( copy );
				await module[ open ]();
				results.push( {
					values: readAll( module ),
					stderr: write.mock.calls
						.map( ( [ text ] ) => String( text ) )
						.join( '' )
						.replace( copy, '<dir>' )
						.replace( /unreadable-\d+/, 'unreadable-<ts>' )
						// The parser's message quotes the undecryptable bytes,
						// which differ per run when a missing key file gets a
						// fresh random key.
						.replace(
							/could not be read \(.*\) — /s,
							'could not be read (<parse error>) — '
						),
					files: readdirSync( copy )
						.map( ( name ) =>
							name.replace( /unreadable-\d+/, 'unreadable-<ts>' )
						)
						.sort(),
				} );
			} finally {
				write.mockRestore();
			}
		}
		const [ fast, full ] = results;
		if ( ! fast || ! full ) {
			throw new Error( 'expected two runs' );
		}
		return [ fast, full ] as const;
	}

	it( 'reads exactly what conf reads from a store conf wrote', async () => {
		const [ fast, full ] = await readBothWays( await storeWrittenByConf() );
		expect( fast ).toEqual( full );
		expect( fast.values.url ).toBe( 'https://default.example' );
		expect( fast.values.appPasswords?.uuid ).toBe( 'u-1' );
		expect( fast.stderr ).toBe( '' );
	} );

	it( "reads a store encrypted with conf's legacy salt, through conf", async () => {
		const dir = mkdtempSync( join( tmpdir(), 'wrapido-fast-read-' ) );
		scratch.push( dir );
		const key = randomBytes( 32 ).toString( 'hex' );
		const iv = randomBytes( 16 );
		const cipher = createCipheriv(
			'aes-256-cbc',
			pbkdf2Sync( key, iv.toString(), 10_000, 32, 'sha512' ),
			iv
		);
		writeFileSync( join( dir, 'credential-key' ), key );
		writeFileSync(
			join( dir, 'credentials.json' ),
			Buffer.concat( [
				iv,
				Buffer.from( ':' ),
				cipher.update(
					JSON.stringify( { url: 'https://legacy.example' } )
				),
				cipher.final(),
			] )
		);
		const [ fast, full ] = await readBothWays( dir );
		expect( fast ).toEqual( full );
		expect( fast.values.url ).toBe( 'https://legacy.example' );
	} );

	it.each( [
		[
			'a key file that does not match',
			( dir: string ) =>
				writeFileSync(
					join( dir, 'credential-key' ),
					randomBytes( 32 ).toString( 'hex' )
				),
			true,
		],
		[
			'a truncated store file',
			( dir: string ) =>
				writeFileSync(
					join( dir, 'credentials.json' ),
					readFileSync( join( dir, 'credentials.json' ) ).subarray(
						0,
						40
					)
				),
			true,
		],
		[
			'a missing key file',
			( dir: string ) => rmSync( join( dir, 'credential-key' ) ),
			true,
		],
		[
			'an unencrypted store file',
			( dir: string ) =>
				writeFileSync(
					join( dir, 'credentials.json' ),
					JSON.stringify( { url: 'https://plain.example' } )
				),
			false,
		],
	] )( 'handles %s exactly as conf does', async ( _label, damage, warns ) => {
		const dir = await storeWrittenByConf();
		damage( dir );
		const [ fast, full ] = await readBothWays( dir );
		expect( fast ).toEqual( full );
		expect( fast.stderr.includes( 'could not be read' ) ).toBe( warns );
	} );

	it( 'creates nothing when there is no store yet', async () => {
		const dir = mkdtempSync( join( tmpdir(), 'wrapido-fast-read-' ) );
		scratch.push( dir );
		const module = await freshConfigModule( join( dir, 'wrapido' ) );
		await module.prepareConfigStore();
		expect( readAll( module ).url ).toBeUndefined();
		expect( existsSync( join( dir, 'wrapido' ) ) ).toBe( false );
	} );

	it( 'sees a write made in the same process', async () => {
		const module = await freshConfigModule( await storeWrittenByConf() );
		await module.prepareConfigStore();
		expect( module.getDefaultUrl() ).toBe( 'https://default.example' );
		await module.loadConfStore();
		module.setDefaults( { url: 'https://changed.example' } );
		expect( module.getDefaultUrl() ).toBe( 'https://changed.example' );
	} );

	it( 'refuses to write before the store was opened for writing', async () => {
		const module = await freshConfigModule( await storeWrittenByConf() );
		await module.prepareConfigStore();
		expect( () =>
			module.setDefaults( { url: 'https://nope.example' } )
		).toThrow( /Internal error/ );
	} );
} );
