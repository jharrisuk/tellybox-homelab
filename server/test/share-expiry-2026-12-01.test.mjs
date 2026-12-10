/* A 30-day share link must not destroy its own response. setTimeout stores a
 * signed 32-bit delay, so a 2,592,000,000 ms expiry overflowed and fired on the
 * next tick. The bounded scheduler re-arms in hops and re-checks the absolute
 * expiry, and an expired share still ends its in-flight response.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { SHARE_TIMER_MAX_MS, armShareExpiry, installPublicShares } from '../shares.mjs';

const DAY = 24 * 60 * 60 * 1000;

test('the share timer cap is far below the signed 32-bit millisecond limit', () => {
	assert.ok(SHARE_TIMER_MAX_MS > 0);
	assert.ok(SHARE_TIMER_MAX_MS <= 60 * 60 * 1000, 'the cap is at most one hour');
	assert.ok(SHARE_TIMER_MAX_MS < 2 ** 31 - 1);
});

test('a fresh 30-day share is not destroyed by its own expiry timer', t => {
	const base = Date.parse('2026-12-01T00:00:00Z');
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: base });
	let destroyed = 0;
	const timer = armShareExpiry(base + 30 * DAY, () => { destroyed++; });
	// The old implementation used one setTimeout of 30 days and fired here.
	t.mock.timers.tick(1);
	assert.equal(destroyed, 0, 'the overflowed delay must not fire on the next tick');
	for (let hop = 0; hop < 725 && destroyed === 0; hop++) t.mock.timers.tick(SHARE_TIMER_MAX_MS);
	assert.equal(destroyed, 1, 'the re-armed hops end the response at the real expiry');
	timer.clear();
	t.mock.timers.tick(60 * DAY);
	assert.equal(destroyed, 1, 'a cleared timer never fires again');
});

test('an already expired share ends immediately and a clear stops a pending timer', t => {
	const base = Date.parse('2026-12-01T00:00:00Z');
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: base });
	let destroyed = 0;
	armShareExpiry(base - 1, () => { destroyed++; });
	assert.equal(destroyed, 1);
	const pending = armShareExpiry(base + 30 * DAY, () => { destroyed++; });
	pending.clear();
	for (let hop = 0; hop < 725; hop++) t.mock.timers.tick(SHARE_TIMER_MAX_MS);
	assert.equal(destroyed, 1, 'a closed response clears the pending expiry');
});

function share(expires) {
	return { id: 'share-1', itemId: 'dispatch-movie-1', type: 'Movie', title: 'Expiry Film', overview: '', owner: 'share:owner', expires };
}

async function harness(t, { expires, delayMs }) {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'tellybox-share-expiry-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const plays = [];
	const app = express();
	app.use(express.json());
	installPublicShares(app, {
		shares: { resolve: token => {
			if (token !== 'a'.repeat(64)) return null;
			const value = typeof expires === 'function' ? expires() : expires;
			return value > Date.now() ? share(value) : null;
		} },
		publicDirectory: directory,
		hlsFile: path.join(directory, 'share-hls.js'),
		playback: async (req, res) => { plays.push(req.body); await new Promise(resolve => setTimeout(resolve, delayMs)); res.json({ started: true }); },
		stream: (req, res) => res.end(),
		session: (req, res) => res.end(),
		identity: () => ({ local: true }),
		sameOrigin: () => true
	});
	const server = app.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	return { base: 'http://127.0.0.1:' + server.address().port, plays };
}

const playShare = base => fetch(base + '/share/' + 'a'.repeat(64) + '/play', {
	method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ignored' })
});

test('a fresh 30-day share answers its playback request instead of self-destructing', async t => {
	const f = await harness(t, { expires: () => Date.now() + 30 * DAY, delayMs: 120 });
	const response = await playShare(f.base);
	assert.equal(response.status, 200, 'the in-flight response survives a 30-day expiry');
	assert.deepEqual(await response.json(), { started: true });
	assert.equal(f.plays.length, 1);
});

test('a share that expires while its response is in flight is still ended', async t => {
	const f = await harness(t, { expires: () => Date.now() + 80, delayMs: 400 });
	await assert.rejects(playShare(f.base), error => {
		assert.ok(error instanceof TypeError, 'the response is destroyed at the absolute expiry');
		return true;
	});
});

test('an expired share is refused before any timer is armed', async t => {
	const f = await harness(t, { expires: Date.now() - 1, delayMs: 10 });
	const response = await fetch(f.base + '/share/' + 'a'.repeat(64) + '/info');
	assert.equal(response.status, 410);
	assert.match(await response.text(), /no longer available/i);
	assert.equal(f.plays.length, 0);
});
