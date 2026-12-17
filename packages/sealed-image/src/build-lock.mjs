// One build per owner at a time, and cleaning up only what nobody builds on.
//
// An app notes the builder it started (`onStarted`), so that a window closed
// during a build leaves nothing running: the next opening forgets the noted
// builder. But a note alone does not say whether its window was closed. On
// 17 Dec 2026 a person opened the app in a second tab during a build, and the
// second tab forgot the builder the first one was working on.
//
// So the note says which browser wrote it (`noteOf`), and the window that
// builds holds a Web Lock for as long as it builds. The browser drops the
// lock when the window closes, crashes or is discarded, whatever the page was
// doing. From that:
// - the lock is held: a window of this browser builds. Hands off.
// - the lock is free and the note is this browser's: its window is gone. Clean up.
// - the note is another browser's (a synced profile): its lock cannot be seen
//   from here, so it counts as left only when it is older than any build.

/** Longer than a build with its transfer takes (measured up to an hour). */
export const LEFT_AFTER_MS = 90 * 60_000;

const BROWSER_KEY = 'ls-build-browser';

/** A build refused because one runs already: `here` (a window of this browser) or `elsewhere` (another browser or device). */
export class BuildRunningError extends Error {
	/** @param {'here' | 'elsewhere'} where */
	constructor(where) {
		super(where === 'here' ? 'a build runs in another window of this browser' : 'a build runs in another browser or on another device');
		this.name = 'BuildRunningError';
		this.code = where === 'here' ? 'building-here' : 'building-elsewhere';
		this.where = where;
	}
}

/**
 * A random id of this browser, kept in its storage. It names no person and no
 * device; null when nothing can be kept (then notes are judged by age only).
 * @param {Pick<Storage, 'getItem' | 'setItem'> | null} [storage]
 * @returns {string | null}
 */
export function browserId(storage) {
	try {
		const s = storage === undefined ? globalThis.localStorage : storage;
		if (!s) return null;
		const known = s.getItem(BROWSER_KEY);
		if (known) return known;
		const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
		s.setItem(BROWSER_KEY, id);
		return s.getItem(BROWSER_KEY);
	} catch {
		return null;
	}
}

/**
 * What to add to the note of a started builder.
 * @param {{ browser?: string | null, now?: number }} [o]
 * @returns {{ browser: string | null, at: string }}
 */
export const noteOf = ({ browser = browserId(), now = Date.now() } = {}) => ({ browser, at: new Date(now).toISOString() });

/**
 * What a note says once the lock is ours. `sameBrowserProven`: the lock could
 * be asked at all; without Web Locks this browser's own note proves nothing.
 * @param {{ browser?: string | null, at?: string } | null | undefined} note
 * @param {{ browser?: string | null, now?: number, leftAfterMs?: number, sameBrowserProven?: boolean }} [o]
 * @returns {'none' | 'left' | 'elsewhere'}
 */
export function judgeNote(note, { browser = browserId(), now = Date.now(), leftAfterMs = LEFT_AFTER_MS, sameBrowserProven = true } = {}) {
	if (!note) return 'none';
	if (sameBrowserProven && browser && note.browser === browser) return 'left';
	const at = Date.parse(note.at ?? '');
	// A note without a time is from before this rule: nothing to wait for.
	return !Number.isFinite(at) || now - at >= leftAfterMs ? 'left' : 'elsewhere';
}

/** @param {any} locks @param {string} name @param {(got: boolean, proven: boolean) => Promise<any>} fn */
const underLock = (locks, name, fn) =>
	locks?.request ? locks.request(`ls-build:${name}`, { ifAvailable: true }, (/** @type {any} */ lock) => fn(Boolean(lock), true)) : fn(true, false);

/**
 * @typedef {{
 *   name: string,
 *   readNote: () => Promise<any> | any,
 *   cleanUp: (note: any) => Promise<any> | any,
 *   locks?: any, browser?: string | null, now?: () => number, leftAfterMs?: number
 * }} Guard `name`: one per owner, e.g. the app key's address. `readNote`: the note as it is stored now, not as the page loaded it.
 * `cleanUp`: forgets the noted builder and removes the note.
 */

/**
 * Run a build while no other window builds for the same owner. A note that a
 * closed window left is cleaned up first; a clean-up that fails does not stop
 * the build. Throws BuildRunningError when a build runs already.
 * @template T
 * @param {Guard} guard @param {() => Promise<T>} build
 * @returns {Promise<T>}
 */
export async function runBuildExclusively({ name, readNote, cleanUp, locks = globalThis.navigator?.locks, browser = browserId(), now = Date.now, leftAfterMs }, build) {
	return underLock(locks, name, async (got, sameBrowserProven) => {
		if (!got) throw new BuildRunningError('here');
		const note = await readNote();
		const state = judgeNote(note, { browser, now: now(), leftAfterMs, sameBrowserProven });
		if (state === 'elsewhere') throw new BuildRunningError('elsewhere');
		if (state === 'left') await Promise.resolve().then(() => cleanUp(note)).catch(() => {});
		return build();
	});
}

/**
 * For an app's opening: clean up what a closed window left, and nothing a
 * build still needs. The lock is held meanwhile, so no build starts in between.
 * @param {Guard} guard
 * @returns {Promise<'none' | 'cleaned' | 'here' | 'elsewhere'>} `here` and `elsewhere`: a build runs, nothing was touched
 */
export async function cleanUpLeftBuild({ name, readNote, cleanUp, locks = globalThis.navigator?.locks, browser = browserId(), now = Date.now, leftAfterMs }) {
	return underLock(locks, name, async (got, sameBrowserProven) => {
		if (!got) return 'here';
		const note = await readNote();
		const state = judgeNote(note, { browser, now: now(), leftAfterMs, sameBrowserProven });
		if (state !== 'left') return state;
		await cleanUp(note);
		return 'cleaned';
	});
}
