import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateMainKeys } from '../relay-media/keys.mjs';
import { createWorkerRegistry } from '../relay-media/registry.mjs';
import { createRelayMedia } from '../relay-media/manager.mjs';
import { createSessionLimits, SESSION_LIMIT } from '../session-limits.mjs';

/**
 * Audit finding #13 — relay revocation/accounting settled on the caller's flag.
 *
 * Invariants under test (manager + server screen ownership):
 *  1. Settlement follows the OBSERVED worker acknowledgement. A caller-supplied
 *     `acknowledged` flag can never upgrade or downgrade it.
 *  2. An unacknowledged stop becomes a tombstone exactly like an unacknowledged
 *     revoke: the manager keeps owning the screen slot (via prepare's onRelease
 *     wiring) and the relay slot until tombstoneTick() expires it. No screen
 *     release, no replacement admission in between.
 *  3. An acknowledged stop/revoke releases the screen immediately and exactly
 *     once — no added latency, no double release.
 *  4. Grant expiry alone (45 s) never releases the screen; the tombstone (90 s)
 *     does, because until then the worker may still hold a valid grant.
 *
 * The service is assembled from keys + registry + manager exactly the way
 * install.mjs createEnabledService does, minus the express routes: no network,
 * no node_modules, fake clock, injectable worker client (fetcher).
 *
 * The relay branch of server.mjs stop() cannot be imported without booting the
 * full server, so `stopSession()` below mirrors it 1:1 (server.mjs:3089-3116
 * after the fix): no direct sessionLimits.release for relay sessions, and the
 * session entry is deleted only once the manager no longer holds the lease —
 * otherwise sessionLimits.tick() would sweep the held screen as an orphan. The
 * onRelease closure passed to prepare() mirrors the three server.mjs prepare
 * call sites (prepareCatchup/prepareDirectChannel/prepareVod).
 */

const accountKey = 'person:' + 'a'.repeat(32);
const TOMBSTONE_MS = 90000; // manager default (install.mjs does not override it)

function prepareBody() {
	return { workerId: 'relay-worker-1', workerSessionId: 'ws-1', sessionUrl: '/relay-media/v1/s/v1.fake/index.m3u8',
		method: 'Transcode', duration: 1234, audio: [], subtitles: [], subtitleIndex: -1, position: 0 };
}

function harness(t, { stopAcks = true, stopError = null, maxSessions = 1 } = {}) {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'relay-settlement-013-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const state = { now: 1_000_000 };
	const clock = () => state.now;
	const calls = { prepare: 0, stop: 0 };
	const viewer = { personId: 'a'.repeat(32) };
	// Injectable worker client: prepare always succeeds; the stop acknowledgement
	// is configurable (HTTP refusal or transport failure). Nothing is dialled.
	const fetcher = async url => {
		const pathname = String(new URL(url).pathname);
		if (pathname.endsWith('/internal/worker/prepare')) {
			calls.prepare++;
			return new Response(JSON.stringify(prepareBody()), { status: 200 });
		}
		if (pathname.endsWith('/internal/worker/stop')) {
			calls.stop++;
			if (stopError) throw stopError;
			return new Response(JSON.stringify({ workerId: 'relay-worker-1', stopped: true }), { status: stopAcks ? 200 : 503 });
		}
		throw new Error('unexpected worker call: ' + pathname);
	};
	const accountLimits = { key: () => accountKey, maxSessions: () => 1,
		status: () => ({ minutes: 0, seconds: 0, dailyMinutes: 0, dailySeconds: 0 }),
		relayBudget: () => ({ remainingSeconds: null }), // unlimited: no lost-contact charges
		charge: () => {}, end: () => {} };
	const sessions = new Map();
	const keys = loadOrCreateMainKeys(directory);
	const registry = createWorkerRegistry(directory, { clock, mainControlKey: keys.control });
	const manager = createRelayMedia({ directory, registry, mainKeys: keys, accountLimits, publicOrigin: 'https://watch.example.test', clock, fetcher, maxSessions });
	const sessionLimits = createSessionLimits({ accountLimits, clock, exists: id => sessions.has(id) });
	// Count effective releases so "exactly once" is observable.
	const rawRelease = sessionLimits.release;
	const releases = [];
	sessionLimits.release = id => { const freed = rawRelease(id); if (freed) releases.push(id); return freed; };
	// Mirrors the fixed server.mjs prepare call sites' onRelease wiring.
	const onRelease = (id, detail) => { sessionLimits.release(id); if (sessions.get(id)?.relayLeaseId) sessions.delete(id); };
	const workerKeys = generateKeyPairSync('ed25519');
	const enrolment = registry.createEnrolment();
	registry.enrol({ token: enrolment.token, workerId: 'relay-worker-1', publicKey: workerKeys.publicKey.export({ type: 'spki', format: 'pem' }),
		controlUrl: 'http://127.0.0.1:18087', mediaPrefix: '/relay-media', version: '0.26.108', capabilities: ['live'] });
	registry.approve('relay-worker-1');
	const touchWorker = () => manager.workerHeartbeat({ workerId: 'relay-worker-1', body: { bytesOutTotal: 0, leases: [] } });
	touchWorker();
	// Mirrors preparePlayback: reserve the screen first, prepare, commit, then a
	// relay media heartbeat (server.mjs updateSession refreshes the reservation
	// through sessionLimits.media for relay sessions).
	async function play(sessionId) {
		sessionLimits.acquire(sessionId, viewer, { pending: true });
		try {
			const relay = await manager.prepare({ session: { id: sessionId }, viewer, itemId: 'dispatch-live-' + 'a'.repeat(36),
				mode: 'live', params: { channelId: 'b'.repeat(36) }, quality: 8000000, onRelease });
			const session = { id: sessionId, viewer, mediaRoute: 'relay', relayLeaseId: relay.leaseId };
			sessions.set(sessionId, session);
			sessionLimits.commit(sessionId);
			sessionLimits.media(sessionId, viewer);
			return { relay, session };
		} catch (error) { sessionLimits.release(sessionId); throw error; }
	}
	// Mirrors the relay branch of server.mjs stop() after the fix.
	async function stopSession(session, { relayRevoke = false } = {}) {
		const relayScreenHeld = () => Boolean(session.relayLeaseId) && manager.leases.has(session.relayLeaseId);
		// `if (!relayRevoke && !session.relayLeaseId) sessionLimits.release(...)` —
		// never true for a relay session: the manager owns the screen.
		const result = relayRevoke
			? await manager.revoke(session.relayLeaseId, 'owner_revoked')
			: await manager.stop(session.relayLeaseId, { acknowledged: true, reason: 'client_stop' });
		if (!relayScreenHeld()) sessions.delete(session.id);
		// Outer .then(): relay sessions never release the screen there either.
		if (!relayScreenHeld()) sessions.delete(session.id);
		return result;
	}
	return { state, manager, sessions, sessionLimits, releases, calls, viewer, onRelease, play, stopSession, touchWorker };
}

test('unacknowledged stop: screen held until tombstone expiry, replacement refused in between', async t => {
	const h = harness(t, { stopAcks: false });
	const { session, relay } = await h.play('session-held');
	assert.ok(relay.grantSeconds > 0, 'the worker holds a live grant');
	// server.mjs passes { acknowledged: true } — the caller's claim must not win.
	const result = await h.stopSession(session);
	assert.equal(result.acknowledged, false, 'settlement follows the worker, not the caller claim');
	assert.equal(result.settlement.acknowledged, false);
	assert.equal(result.settlement.lostContact, true, 'unreconciled grant tail is charged once, like revoke');
	assert.equal(result.settlement.extraChargeSeconds, 0, 'unlimited accounts are not charged (charging covered by relay-quota-090)');
	assert.ok(result.tombstoneUntil >= h.state.now + TOMBSTONE_MS, 'the lease became a tombstone');
	// The manager still owns the screen and the relay slot.
	assert.deepEqual(h.releases, [], 'the screen must not be released before acknowledgement or expiry');
	assert.equal(h.manager.leases.has(session.relayLeaseId), true, 'the tombstone stays in the manager');
	assert.equal(h.manager.status().sessions, 0, 'a tombstone is not an active relay session');
	assert.equal(h.sessions.has('session-held'), true, 'the deferred session entry keeps sessionLimits.tick() off the held screen');
	// Both admission gates refuse a replacement while the tombstone is held.
	assert.throws(() => h.sessionLimits.acquire('session-second', h.viewer, { pending: true }), error => error.code === SESSION_LIMIT);
	await assert.rejects(h.manager.prepare({ session: { id: 'session-capacity' }, viewer: h.viewer, itemId: 'dispatch-live-' + 'c'.repeat(36),
		mode: 'live', params: { channelId: 'd'.repeat(36) }, quality: 8000000, onRelease: h.onRelease }), error => error.code === 'RELAY_CAPACITY');
	// A repeat stop is idempotent and must not re-dial or release anything.
	const again = await h.stopSession(session);
	assert.equal(again.already, true);
	assert.equal(h.calls.stop, 1, 'no second worker stop for a tombstoned lease');
	// sessionLimits.tick() must not sweep the held screen mid-tombstone.
	h.state.now += 15000;
	h.sessionLimits.tick();
	h.manager.tick();
	assert.deepEqual(h.releases, [], 'still held 15 s into the tombstone');
	assert.equal(h.sessions.has('session-held'), true);
	// Tombstone expiry releases the screen exactly once and completes cleanup.
	h.state.now += TOMBSTONE_MS - 15000;
	h.manager.tick();
	assert.deepEqual(h.releases, ['session-held'], 'released exactly once, by the manager, at expiry');
	assert.equal(h.sessions.has('session-held'), false, 'onRelease completes the deferred session removal');
	assert.equal(h.manager.leases.has(session.relayLeaseId), false);
	// The account can be admitted again on both gates.
	h.touchWorker();
	const next = await h.play('session-next');
	assert.ok(next.relay.leaseId, 'a replacement is admitted after expiry');
});

test('acknowledged stop: released immediately, exactly once, no tombstone latency', async t => {
	const h = harness(t, { stopAcks: true });
	const { session } = await h.play('session-acked');
	const result = await h.stopSession(session);
	assert.equal(result.acknowledged, true);
	assert.equal(result.settlement.acknowledged, true);
	assert.equal(result.settlement.lostContact, false, 'an acknowledged stop is not a lost-contact charge');
	assert.equal(result.tombstoneUntil, undefined, 'no tombstone when the worker confirmed');
	assert.deepEqual(h.releases, ['session-acked'], 'released immediately, exactly once');
	assert.equal(h.sessions.has('session-acked'), false);
	assert.equal(h.manager.leases.has(session.relayLeaseId), false);
	assert.equal(h.calls.stop, 1);
	// A replacement is admitted with no clock advance at all.
	const next = await h.play('session-next');
	assert.ok(next.relay.leaseId);
	// An acknowledged revoke behaves the same: immediate, exactly-once release
	// and a settlement that echoes the observed acknowledgement.
	const revoked = await h.stopSession(next.session, { relayRevoke: true });
	assert.equal(revoked.acknowledged, true);
	assert.equal(revoked.settlement.acknowledged, true);
	assert.equal(revoked.settlement.lostContact, false);
	assert.deepEqual(h.releases, ['session-acked', 'session-next'], 'each screen released exactly once');
	assert.equal(h.sessions.has('session-next'), false);
});

test('revoke with a pending grant admits no replacement until expiry; grant expiry alone does not release', async t => {
	const h = harness(t, { stopError: Object.assign(new Error('fetch failed'), { name: 'TypeError' }) });
	const { session, relay } = await h.play('session-revoked');
	assert.equal(relay.grantSeconds, 45, 'a full grant window is outstanding on the worker');
	const result = await h.stopSession(session, { relayRevoke: true });
	assert.equal(result.acknowledged, false);
	assert.equal(result.settlement.acknowledged, false);
	assert.equal(result.settlement.lostContact, true);
	assert.ok(result.tombstoneUntil >= h.state.now + TOMBSTONE_MS);
	assert.deepEqual(h.releases, [], 'revoke must not release the screen while the worker may hold the grant');
	assert.equal(h.sessions.has('session-revoked'), true);
	assert.throws(() => h.sessionLimits.acquire('session-second', h.viewer, { pending: true }), error => error.code === SESSION_LIMIT);
	// The 45 s grant window expiring on its own is NOT the release point; the
	// tombstone is, because main cannot know the worker honoured the revoke.
	h.state.now += 46000;
	h.manager.tick();
	h.sessionLimits.tick();
	assert.deepEqual(h.releases, [], 'grant expiry alone must not release the screen');
	assert.equal(h.manager.leases.has(session.relayLeaseId), true);
	// Tombstone expiry (90 s) releases exactly once and re-admits.
	h.state.now += 45000;
	h.manager.tick();
	assert.deepEqual(h.releases, ['session-revoked'], 'released exactly once at tombstone expiry');
	assert.equal(h.sessions.has('session-revoked'), false);
	assert.equal(h.manager.leases.has(session.relayLeaseId), false);
	h.touchWorker();
	const next = await h.play('session-next');
	assert.ok(next.relay.leaseId, 'a replacement is admitted after expiry');
});

test('settlement follows the worker in both directions, never the caller flag', async t => {
	const h = harness(t, { stopAcks: true });
	const { session } = await h.play('session-owner-race');
	// The owner_race call sites (server.mjs prepareCatchup/prepareDirectChannel/
	// prepareVod) pass acknowledged:false; the observed acknowledgement wins.
	const result = await h.manager.stop(session.relayLeaseId, { acknowledged: false, reason: 'owner_race' });
	assert.equal(result.acknowledged, true, 'an observed ack is not downgraded by the caller flag');
	assert.equal(result.settlement.acknowledged, true);
	assert.equal(result.settlement.lostContact, false);
	assert.deepEqual(h.releases, ['session-owner-race'], 'released immediately, exactly once');
	assert.equal(h.manager.leases.has(session.relayLeaseId), false);
	assert.equal(h.sessions.has('session-owner-race'), false, 'onRelease completes the removal');
	// The opposite direction (caller claims acknowledged, worker does not) is
	// asserted by the first test: settlement.acknowledged === false and the
	// screen stays held until expiry.
});
