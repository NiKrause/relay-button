import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BuildRunningError, LEFT_AFTER_MS, browserId, cleanUpLeftBuild, judgeNote, noteOf, runBuildExclusively } from '../src/build-lock.mjs';

/** Web Locks as a browser has them: one holder per name, `ifAvailable` only. */
function fakeLocks() {
	const held = new Set();
	return {
		held,
		async request(name, _options, fn) {
			if (held.has(name)) return fn(null);
			held.add(name);
			try {
				return await fn({ name });
			} finally {
				held.delete(name);
			}
		}
	};
}
const now = Date.parse('2026-01-02T12:00:00Z');
const minutesAgo = (m) => new Date(now - m * 60_000).toISOString();

/** Two windows of one browser and the profile they share. */
function setUp(over = {}) {
	const profile = { note: null };
	const forgotten = [];
	const guard = {
		name: '0xabc',
		readNote: async () => profile.note,
		cleanUp: async (note) => {
			forgotten.push(note.vprogram);
			profile.note = null;
		},
		locks: fakeLocks(),
		browser: 'one',
		now: () => now,
		...over
	};
	return { profile, forgotten, guard };
}

describe('a second window during a build', () => {
	it('does not touch the builder, and cannot start a build of its own', async () => {
		const { profile, forgotten, guard } = setUp();
		let finish;
		const first = runBuildExclusively(guard, async () => {
			profile.note = { vprogram: 'v1', ...noteOf({ browser: 'one', now }) };
			await new Promise((r) => (finish = r));
			profile.note = null;
			return 'image';
		});
		await new Promise((r) => setTimeout(r, 5));

		assert.equal(await cleanUpLeftBuild(guard), 'here');
		let started = false;
		await assert.rejects(
			runBuildExclusively(guard, async () => void (started = true)),
			(e) => e instanceof BuildRunningError && e.code === 'building-here'
		);
		assert.equal(started, false);
		assert.deepEqual(forgotten, []);

		finish();
		assert.equal(await first, 'image');
		assert.equal(await cleanUpLeftBuild(guard), 'none');
	});

	it('builds for another owner at the same time', async () => {
		const { guard } = setUp();
		let finish;
		const first = runBuildExclusively(guard, () => new Promise((r) => (finish = r)));
		await new Promise((r) => setTimeout(r, 5));
		assert.equal(await runBuildExclusively({ ...guard, name: '0xdef' }, async () => 'other'), 'other');
		finish('done');
		assert.equal(await first, 'done');
	});
});

describe('after a window was closed during a build', () => {
	it('the next opening cleans up at once, in the same browser', async () => {
		const { profile, forgotten, guard } = setUp();
		profile.note = { vprogram: 'v1', browser: 'one', at: minutesAgo(1) };
		assert.equal(await cleanUpLeftBuild(guard), 'cleaned');
		assert.deepEqual(forgotten, ['v1']);
	});

	it('the next build cleans up first, and a failed clean-up does not stop it', async () => {
		const { profile, forgotten, guard } = setUp();
		profile.note = { vprogram: 'v1', browser: 'one', at: minutesAgo(1) };
		assert.equal(await runBuildExclusively(guard, async () => forgotten.length), 1);
		profile.note = { vprogram: 'v2', browser: 'one', at: minutesAgo(1) };
		const broken = { ...guard, cleanUp: () => { throw new Error('offline'); } };
		assert.equal(await runBuildExclusively(broken, async () => 'built'), 'built');
	});

	it('a build that failed lets the lock go', async () => {
		const { guard } = setUp();
		await assert.rejects(runBuildExclusively(guard, async () => { throw new Error('dropped'); }), /dropped/);
		assert.equal(await runBuildExclusively(guard, async () => 'again'), 'again');
	});
});

describe('a build in another browser or on another device', () => {
	it('is left alone until it is older than any build', async () => {
		const { profile, forgotten, guard } = setUp();
		profile.note = { vprogram: 'v1', browser: 'two', at: minutesAgo(20) };
		assert.equal(await cleanUpLeftBuild(guard), 'elsewhere');
		await assert.rejects(runBuildExclusively(guard, async () => 'x'), (e) => e.code === 'building-elsewhere');
		assert.deepEqual(forgotten, []);
		profile.note = { vprogram: 'v1', browser: 'two', at: new Date(now - LEFT_AFTER_MS).toISOString() };
		assert.equal(await cleanUpLeftBuild(guard), 'cleaned');
	});

	it('a note without a browser is judged by its age, one without a time is old', () => {
		const o = { browser: 'one', now };
		assert.equal(judgeNote({ at: minutesAgo(5) }, o), 'elsewhere');
		assert.equal(judgeNote({ at: minutesAgo(120) }, o), 'left');
		assert.equal(judgeNote({}, o), 'left');
		assert.equal(judgeNote(null, o), 'none');
	});
});

describe('without Web Locks or storage', () => {
	it('judges even its own note by age, since another window cannot be seen', async () => {
		const { profile, guard } = setUp({ locks: null });
		profile.note = { vprogram: 'v1', browser: 'one', at: minutesAgo(5) };
		assert.equal(await cleanUpLeftBuild(guard), 'elsewhere');
		profile.note.at = minutesAgo(120);
		assert.equal(await cleanUpLeftBuild(guard), 'cleaned');
	});

	it('keeps one random id per browser, and none when storage is blocked', () => {
		const kept = new Map();
		const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
		const id = browserId(storage);
		assert.match(id, /^[0-9a-f]{32}$/);
		assert.equal(browserId(storage), id);
		assert.equal(browserId(null), null);
		assert.equal(browserId({ getItem: () => { throw new Error('blocked'); }, setItem: () => {} }), null);
	});
});
