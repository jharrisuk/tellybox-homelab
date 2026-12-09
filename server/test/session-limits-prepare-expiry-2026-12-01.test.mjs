import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionLimits, SESSION_LIMIT } from '../session-limits.mjs';

// Fix 3: a pending reservation can expire during a slow preparation. Publishing
// must then re-acquire atomically or fail, never leave the session uncounted.

const viewer = { personId: 'a'.repeat(32) };

function setup({ maxSessions = 1, pendingMs = 60000, pendingHoldMs = 10 * 60000 } = {}) {
	let clock = 1_000_000;
	const limits = createSessionLimits({ clock: () => clock, exists: () => true,
		accountLimits: { key: () => 'person:a', maxSessions: () => maxSessions }, pendingMs, pendingHoldMs });
	return { limits, advance: ms => { clock += ms; } };
}

test('an expired pending reservation cannot publish an uncounted session', async () => {
	const { limits, advance } = setup();
	limits.acquire('session-1', viewer, { pending: true });
	assert.equal(limits.count(viewer), 1);
	advance(60000);
	limits.tick();
	assert.equal(limits.count(viewer), 0, 'the pending TTL releases a stuck preparation');
	assert.equal(limits.commit('session-1'), false, 'commit reports the lost reservation');

	// With capacity free, publishing re-acquires atomically and stays counted.
	await limits.hold('session-1', viewer);
	assert.equal(limits.count(viewer), 1);
	assert.equal(limits.commit('session-1'), true);
});

test('a lost reservation is refused with the existing busy error and revokes what was prepared', async () => {
	const { limits, advance } = setup({ maxSessions: 1 });
	limits.acquire('session-1', viewer, { pending: true });
	advance(60000);
	limits.tick();
	limits.acquire('other', viewer);
	assert.equal(limits.count(viewer), 1);

	const refused = [];
	await assert.rejects(() => limits.hold('session-1', viewer, { onRefuse: error => { refused.push(error); } }),
		error => error.status === 429 && error.code === SESSION_LIMIT
			&& error.message === 'This account is already watching on another screen. Stop playback there before starting here.');
	assert.equal(refused.length, 1, 'the caller is told to revoke the relay lease');
	assert.equal(refused[0].code, SESSION_LIMIT);
	assert.equal(limits.count(viewer), 1, 'the other screen keeps its slot');
	assert.deepEqual(limits.snapshot().map(entry => entry.id), ['other']);
});

test('refresh keeps a slow-but-live preparation counted, with a hard hold cap', () => {
	const slow = setup();
	slow.limits.acquire('slow', viewer, { pending: true });
	slow.advance(45000);
	assert.equal(slow.limits.refresh('slow'), true);
	slow.limits.tick();
	slow.advance(45000);
	assert.equal(slow.limits.refresh('slow'), true);
	slow.limits.tick();
	assert.equal(slow.limits.count(viewer), 1, 'a refreshed preparation survives the 60s sweep');
	assert.equal(slow.limits.commit('slow'), true);

	const capped = setup({ pendingHoldMs: 90000 });
	capped.limits.acquire('hung', viewer, { pending: true });
	capped.advance(95000);
	assert.equal(capped.limits.refresh('hung'), false, 'refresh cannot extend past the total hold cap');
	capped.limits.tick();
	assert.equal(capped.limits.count(viewer), 0, 'a hung preparation still expires');
	assert.equal(capped.limits.commit('hung'), false);
});

test('refresh is a no-op once the reserve is committed', () => {
	const { limits, advance } = setup();
	limits.acquire('session-1', viewer, { pending: true });
	assert.equal(limits.commit('session-1'), true);
	advance(1000);
	assert.equal(limits.refresh('session-1'), false);
	assert.equal(limits.count(viewer), 1);
});
