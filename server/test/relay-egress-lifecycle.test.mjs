/* The per-lease egress counter and the stop settlement.
 *
 * `egress.sessions` is keyed by lease id and written from every worker
 * heartbeat. Every lease-ending path must remove its entry, otherwise a
 * long-uptime main process leaks one Map entry per relay session ever played.
 *
 * A stop the worker does not acknowledge must settle as lost contact, exactly
 * like revocation does, so an unconfirmed stop cannot refund reserved time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createRelayMedia } from '../relay-media/manager.mjs';
import { readPrivateKey } from '../relay-media/protocol.mjs';

const workerId = 'relay-worker-test';
const accountKey = 'person:' + 'a'.repeat(32);
const leaseSeconds = 45;

function privateKey() {
	const pair = generateKeyPairSync('ed25519');
	return readPrivateKey(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
}

function fixture() {
	let now = 1_000_000;
	let charged = 0;
	const state = { stopOk: true };
	const receipt = (body, ok = true, status = ok ? 200 : 503) => ({
		ok, status, text: async () => JSON.stringify(body)
	});
	const fetcher = async (url, options) => {
		const route = new URL(url).pathname;
		if (route === '/internal/worker/prepare') {
			return receipt({
				workerId,
				workerSessionId: 'ws-' + Math.random().toString(16).slice(2),
				sessionUrl: '/relay-media/v1/s/' + 'token-' + Math.random().toString(16).slice(2),
				duration: 60
			});
		}
		if (route === '/internal/worker/stop') {
			return state.stopOk ? receipt({ workerId }) : receipt({ error: 'worker refused the stop' }, false);
		}
		throw new Error('Unexpected relay control route: ' + route);
	};
	const registry = {
		approved: () => ({ workerId, controlUrl: 'http://127.0.0.1:9191', lastSeen: now }),
		touch: () => {}
	};
	const manager = createRelayMedia({
		directory: 'unused-in-this-test',
		registry,
		mainKeys: { control: { privateKey: privateKey() }, media: { privateKey: privateKey() } },
		clock: () => now,
		fetcher,
		publicOrigin: 'https://watch.example.test',
		accountLimits: {
			key: () => accountKey,
			relayBudget: () => ({ remainingSeconds: 3600, unlimited: false }),
			status: () => ({ seconds: charged }),
			charge: (key, seconds) => { charged += seconds; }
		}
	});
	return {
		manager,
		state,
		advance: ms => { now += ms; },
		charged: () => charged
	};
}

async function prepare(manager, index) {
	const result = await manager.prepare({
		session: { id: 'session-' + index },
		viewer: { key: accountKey },
		itemId: 'dispatch-live-' + 'a'.repeat(30) + index,
		mode: 'live',
		params: { channelId: 'b'.repeat(36) },
		quality: 8000000
	});
	return result.leaseId;
}

function report(manager, leaseId, bytesOutTotal = 1234) {
	return manager.workerHeartbeat({
		workerId,
		body: { bytesOutTotal, leases: [{ leaseId, seq: 1, bytesOutTotal, resourceState: 'playing' }] }
	});
}

test('stop, revoke and tombstone expiry each release the egress session', async () => {
	const f = fixture();

	const stopped = await prepare(f.manager, 1);
	report(f.manager, stopped);
	assert.equal(f.manager.egress.sessions.get(stopped), 1234, 'an active lease is tracked');
	assert.equal((await f.manager.stop(stopped)).acknowledged, true);
	assert.equal(f.manager.egress.sessions.size, 0, 'stop removes its own entry');

	const revoked = await prepare(f.manager, 2);
	report(f.manager, revoked);
	assert.equal(f.manager.egress.sessions.size, 1);
	assert.equal((await f.manager.revoke(revoked, 'test_revoke')).acknowledged, true);
	assert.equal(f.manager.egress.sessions.size, 0, 'a confirmed revoke removes its entry');

	// An unacknowledged revoke keeps the lease as a tombstone, but the session
	// itself has ended: its egress entry must go immediately and stay gone when
	// the tombstone expires.
	f.state.stopOk = false;
	const tombstoned = await prepare(f.manager, 3);
	report(f.manager, tombstoned);
	assert.equal(f.manager.egress.sessions.size, 1);
	const result = await f.manager.revoke(tombstoned, 'revoked');
	assert.equal(result.acknowledged, false);
	assert.equal(f.manager.egress.sessions.size, 0, 'revoke releases the egress entry');
	assert.equal(f.manager.leases.has(tombstoned), true, 'the tombstone is still held for ended responses');

	f.advance(90_001);
	f.manager.tick();
	assert.equal(f.manager.leases.has(tombstoned), false, 'the tombstone expires');
	assert.equal(f.manager.egress.sessions.size, 0, 'tombstone expiry leaves no egress entry');
});

test('a stop the worker does not acknowledge settles as lost contact', async () => {
	const f = fixture();
	f.state.stopOk = false;
	const leaseId = await prepare(f.manager, 1);
	const result = await f.manager.stop(leaseId);
	assert.equal(result.stopped, true);
	assert.equal(result.acknowledged, false);
	assert.equal(result.settlement.lostContact, true, 'an unconfirmed stop is a lost contact');
	assert.equal(result.settlement.extraChargeSeconds, leaseSeconds, 'the unreconciled grant is charged once');
	assert.equal(f.charged(), leaseSeconds);
});

test('a confirmed stop keeps the acknowledged settlement unchanged', async () => {
	const f = fixture();
	const leaseId = await prepare(f.manager, 1);
	const result = await f.manager.stop(leaseId);
	assert.equal(result.acknowledged, true);
	assert.equal(result.settlement.acknowledged, true);
	assert.equal(result.settlement.lostContact, false);
	assert.equal(result.settlement.extraChargeSeconds, 0, 'a confirmed stop charges nothing extra');
	assert.equal(f.charged(), 0);
});
