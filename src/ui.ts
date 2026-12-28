/**
 * External dependencies
 */
import type * as CliProgress from 'cli-progress';
import { clearLine, cursorTo } from 'node:readline';
import type { Ora } from 'ora';
import picocolors from 'picocolors';

/**
 * Internal dependencies
 */
import { lazyRequire } from './core/lazy.js';

// Every colorized call site in this codebase imports `pc` from here (rather
// than straight from `picocolors`) so that `setColorEnabled` - called once,
// at startup, from the resolved `--no-color` flag - can override picocolors'
// own TTY-based auto-detection everywhere at once via this live binding.
let pc = picocolors.createColors( true );

/** Env values that mean "off" (for `WRAPIDO_AGENT`, `AI_AGENT`, ...). */
const FALSY_ENV = [ '', '0', 'false', 'no', 'off' ];

/**
 * Env vars that AI coding agents export in the shells they launch. Only
 * markers documented (or, for Codex/Copilot, widely reported) as identifying
 * an agent-controlled terminal — never user config/credentials a human could
 * set themselves, like `COPILOT_MODEL`/`COPILOT_GITHUB_TOKEN` or an API key.
 * `CURSOR_AGENT` is also set in a human typing in Cursor's own terminal, not
 * just an autonomous run — same trade-off as `CLAUDECODE`/`WRAPIDO_AGENT=0`
 * exists to opt back out of it.
 */
const AGENT_ENV_MARKERS = [
	'CLAUDECODE',
	'CODEX_CI',
	'CODEX_SANDBOX',
	'CODEX_THREAD_ID',
	'COPILOT_AGENT',
	'COPILOT_ALLOW_ALL',
	'CLINE_ACTIVE',
	'CURSOR_AGENT',
];

/**
 * Whether an env var is set to something other than a "false" value.
 * @param name The environment variable name.
 * @return True when set and not empty/`0`/`false`/`no`/`off`.
 */
function envOn( name: string ): boolean {
	return ! FALSY_ENV.includes(
		( process.env[ name ] ?? '' ).trim().toLowerCase()
	);
}

/**
 * Which env var turned agent mode on, or undefined when it is off. An
 * explicit `WRAPIDO_AGENT` always wins (a false value is the human
 * escape hatch); otherwise `AI_AGENT` or a known agent marker enables it.
 * @return The triggering variable's name, or undefined when agent mode is off.
 */
export function agentModeReason(): string | undefined {
	if ( process.env.WRAPIDO_AGENT !== undefined ) {
		return envOn( 'WRAPIDO_AGENT' ) ? 'WRAPIDO_AGENT' : undefined;
	}
	// AI_AGENT is the cross-tool convention: a falsy value is an explicit
	// opt-out too, same as WRAPIDO_AGENT — it doesn't fall through to a
	// more specific marker like CLAUDECODE.
	if ( process.env.AI_AGENT !== undefined ) {
		return envOn( 'AI_AGENT' ) ? 'AI_AGENT' : undefined;
	}
	return AGENT_ENV_MARKERS.find( envOn );
}

/**
 * Whether agent mode is on — set `WRAPIDO_AGENT=1`, or it is detected from
 * an AI agent's environment (see {@link agentModeReason}): plain,
 * machine-friendly output with no spinners or colour, JSON by default.
 * @return True when agent mode is on.
 */
export function agentMode(): boolean {
	return agentModeReason() !== undefined;
}

/**
 * Whether colorized output is wanted by default: on (even when piped, as
 * always) unless `NO_COLOR` is set or agent mode is on.
 * @return True when colorized output is appropriate by default.
 */
export function colorByDefault(): boolean {
	return ! process.env.NO_COLOR && ! agentMode();
}

/**
 * Enables or disables color for every `pc.*` call in the app, overriding
 * picocolors' own detection, so the resolved `--no-color`/`NO_COLOR`/agent-mode
 * decision (see `colorByDefault`) is the only thing that controls color.
 * @param enabled Whether colorized output should be emitted.
 */
export function setColorEnabled( enabled: boolean ): void {
	pc = picocolors.createColors( enabled );
}

/** Whether `--debug` is on (see {@link setDebugOutput}). */
let debugOutput = false;

/**
 * Records whether `--debug` is on. Its request log is printed line by line to
 * stderr, so spinners and animated progress bars (which redraw the current
 * line) are turned off to keep the two from interleaving.
 * @param enabled Whether `--debug` is on.
 */
export function setDebugOutput( enabled: boolean ): void {
	debugOutput = enabled;
}

/** `ora`, once {@link loadSpinnerLibrary} has loaded it. */
let oraModule: typeof import( 'ora' ).default | undefined;

/**
 * Loads `ora` (ESM-only, so it can't be required synchronously). `cli.ts`
 * awaits this before running any command that can show a spinner or a
 * `notice` in human mode; agent mode and `version`/`config` never load it.
 */
export async function loadSpinnerLibrary(): Promise< void > {
	oraModule ??= ( await import( 'ora' ) ).default;
}

/**
 * The loaded `ora`.
 * @return The `ora` factory.
 */
function loadedOra(): typeof import( 'ora' ).default {
	if ( ! oraModule ) {
		throw new Error(
			'Internal error: the spinner library was used before loadSpinnerLibrary() was awaited.'
		);
	}
	return oraModule;
}

/**
 * Starts a terminal spinner, unless spinners are disabled (`--quiet`, agent mode or `--debug`).
 * @param text    Label shown next to the spinner.
 * @param enabled Whether spinners are enabled for this invocation.
 * @return The running spinner, or undefined when disabled.
 */
export function spinner( text: string, enabled: boolean ): Ora | undefined {
	if ( ! enabled || agentMode() || debugOutput ) {
		return undefined;
	}
	// isEnabled is forced on: humans keep spinners even when piped (as always).
	return loadedOra()( { text, isEnabled: true } ).start();
}

/**
 * Runs an async task behind a spinner, marking it succeeded or failed based on
 * whether the task throws.
 * @param text    Label shown next to the spinner.
 * @param enabled Whether spinners are enabled for this invocation.
 * @param task    The async work to run.
 * @return The task's resolved value.
 */
export async function withSpinner< T >(
	text: string,
	enabled: boolean,
	task: () => Promise< T >
): Promise< T > {
	const spin = spinner( text, enabled );
	try {
		const result = await task();
		spin?.succeed( text );
		return result;
	} catch ( error ) {
		spin?.fail( text );
		throw error;
	}
}

/**
 * Prints a one-off informational line, unless progress output is disabled.
 * Uses `ora`'s persisted-line output (like `withSpinner`'s final state line)
 * rather than `console.*`, so it prints immediately — e.g. before a
 * following sequence of `withSpinner` calls — instead of being batched into
 * a command's final returned output string.
 * @param message The note to print.
 * @param enabled Whether progress output is enabled for this invocation —
 *                pass the same value `spinner`'s `enabled` param gets
 *                (typically `! flags.quiet`).
 */
export function notice( message: string, enabled: boolean ): void {
	if ( ! enabled ) {
		return;
	}
	if ( agentMode() ) {
		process.stderr.write( `${ message }\n` );
		return;
	}
	loadedOra()().info( message );
}

/** A running progress bar, as returned by {@link createProgressBar}. */
export interface ProgressBar {
	/**
	 * Advances the bar.
	 * @param by How many steps to advance (default 1; bytes for a download bar).
	 */
	tick: ( by?: number ) => void;
	/**
	 * Prints a line above the bar without disturbing it (the bar redraws
	 * itself on the line below immediately after).
	 * @param message The line to print.
	 */
	log: ( message: string ) => void;
	/**
	 * Prints a plain line (no icon) above the bar, e.g. an error. Unlike
	 * `log`, never dropped: a disabled bar still writes it to stderr.
	 * @param line The line to print.
	 */
	print: ( line: string ) => void;
	/** Stops the bar, leaving the terminal on a fresh line below it. */
	finish: () => void;
}

/**
 * Real WP-CLI's own progress bar (`\cli\progress\Bar`) look: a message,
 * the percentage, a `[===>   ]`-style ASCII bar, and elapsed/estimated
 * time — reproduced here with `cli-progress`'s own preset mechanism.
 */
const WP_CLI_PROGRESS_PRESET: CliProgress.Preset = {
	barCompleteChar: '=',
	barIncompleteChar: ' ',
	format: '{msg}  {percentage}% [{bar}] {duration_formatted} / {eta_formatted}',
};

/** A no-op progress bar, returned by {@link createProgressBar} when disabled. */
const NULL_PROGRESS_BAR: ProgressBar = {
	tick() {},
	log() {},
	print( line: string ) {
		process.stderr.write( `${ line }\n` );
	},
	finish() {},
};

/**
 * Starts a WP-CLI-styled progress bar, unless progress output is disabled
 * or there's nothing to track. Writes to stderr, like `spinner`/`notice`,
 * so stdout stays clean for scripts parsing e.g. `--format=json` output.
 * @param message Label shown before the bar (e.g. `Generating wp/v2/posts`).
 * @param total   The number of `tick()` calls that make up 100%.
 * @param enabled Whether the bar is enabled for this invocation — pass the
 *                same value `spinner`'s `enabled` param gets (typically
 *                `! flags.quiet`).
 * @return The running progress bar.
 */
export function createProgressBar(
	message: string,
	total: number,
	enabled: boolean
): ProgressBar {
	if ( ! enabled || total <= 0 ) {
		return NULL_PROGRESS_BAR;
	}
	if ( agentMode() || debugOutput ) {
		// No animated bar: cli-progress redraws with \r and hides the cursor
		// via raw ANSI, which is exactly the noise agent mode exists to avoid,
		// and it would interleave with `--debug`'s request log.
		// One plain start line, tick()'s existing `log()` calls still report
		// per-item messages as-is, and one plain finish line with the count.
		let done = 0;
		notice( message, true );
		return {
			tick( by = 1 ) {
				done += by;
			},
			log( logMessage: string ) {
				notice( logMessage, true );
			},
			print( line: string ) {
				process.stderr.write( `${ line }\n` );
			},
			finish() {
				notice( `${ message }: done (${ done }/${ total }).`, true );
			},
		};
	}
	const cliProgress =
		lazyRequire< typeof import( 'cli-progress' ) >( 'cli-progress' );
	const bar = new cliProgress.SingleBar(
		{
			hideCursor: true,
			clearOnComplete: false,
			stream: process.stderr,
		},
		WP_CLI_PROGRESS_PRESET
	);
	bar.start( total, 0, { msg: message } );
	// cli-progress disables terminal line wrapping (and hides the cursor)
	// until `stop()`; a Ctrl-C mid-bar would otherwise kill the process
	// first and leave the user's terminal unable to wrap long lines.
	const onSigint = () => {
		bar.stop();
		process.exit( 130 );
	};
	process.once( 'SIGINT', onSigint );
	return {
		tick( by = 1 ) {
			bar.increment( by );
		},
		// Routed through `notice` (ora), not cli-progress's own `MultiBar.log()`
		// buffering — that buffer only ever flushes on the bar's own redraw
		// timer, which (like the bar itself) never fires outside a real TTY,
		// so a message logged just before the bar finishes could be silently
		// lost. `notice` prints immediately and unconditionally instead.
		log( logMessage: string ) {
			clearBarLine();
			notice( logMessage, true );
		},
		print( line: string ) {
			clearBarLine();
			process.stderr.write( `${ line }\n` );
		},
		finish() {
			process.off( 'SIGINT', onSigint );
			bar.stop();
		},
	};
}

/**
 * Erases the progress bar's current line, so a message printed while the bar
 * is drawn starts on a clean line instead of after (or over) the bar's text.
 * The bar redraws itself below on its next tick.
 */
function clearBarLine(): void {
	if ( process.stderr.isTTY ) {
		clearLine( process.stderr, 0 );
		cursorTo( process.stderr, 0 );
	}
}

/**
 * Formats a green "Success: ..." line for CLI output.
 * @param message The success message.
 */
export function success( message: string ): string {
	return pc.green( `Success: ${ message }` );
}

/**
 * Formats a yellow "Warning: ..." line for CLI output.
 * @param message The warning message.
 */
export function warn( message: string ): string {
	return pc.yellow( `Warning: ${ message }` );
}

/**
 * Formats a red error line for CLI output.
 * @param message The error message.
 */
export function errorText( message: string ): string {
	return pc.red( message );
}

export { pc };
