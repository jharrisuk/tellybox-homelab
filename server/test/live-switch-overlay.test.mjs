import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { createLiveSwitchMonitor, LIVE_SWITCH_POLL_MS } from '../activity.mjs';

const channel = '12345678-1234-1234-1234-123456789abc';
const stats = (streamId, startedAt = 123) => ({
	live: { channels: [{ channel_id: channel, stream_id: streamId, started_at: startedAt }] }
});

function fixture(initial = stats(10)) {
	let now = 10000;
	let calls = 0;
	let read = async () => initial;
	const sessions = new Map();
	const add = (id, extra = {}) => {
		const session = { id, itemId: 'dispatch-live-' + channel, direct: {}, live: true, updated: now, ...extra };
		sessions.set(id, session);
		return session;
	};
	const monitor = createLiveSwitchMonitor({ sessions, clock: () => now, readStats: signal => {
		calls++;
		return read(signal);
	} });
	return {
		add, sessions, monitor, calls: () => calls,
		advance: (ms = LIVE_SWITCH_POLL_MS) => { now += ms; },
		set: data => { read = async () => data; },
		read: fn => { read = fn; }
	};
}

test('only a changed upstream stream produces a single notice', async () => {
	const f = fixture();
	const session = f.add('one');
	await f.monitor.poll();
	assert.equal(f.monitor.take(session), false, 'the initial observation is a baseline');
	f.advance();
	await f.monitor.poll();
	assert.equal(f.monitor.take(session), false, 'unchanged stream');
	f.advance();
	f.set(stats('11'));
	await f.monitor.poll();
	assert.equal(f.monitor.take(session), true);
	assert.equal(f.monitor.take(session), false, 'a second heartbeat returns the normal response');
});

test('same-channel viewers each have their own notice and a newly joined viewer has none', async () => {
	const f = fixture();
	const one = f.add('one');
	const two = f.add('two');
	await f.monitor.poll();
	assert.equal(f.calls(), 1, 'one shared request');
	const newcomer = f.add('new');
	f.advance();
	f.set(stats(12));
	await f.monitor.poll();
	assert.equal(f.monitor.take(one), true);
	assert.equal(f.monitor.take(one), false);
	assert.equal(f.monitor.take(two), true);
	assert.equal(f.monitor.take(newcomer), false);
});

test('failed and ambiguous observations clear the baseline', async () => {
	for (const read of [
		async () => { throw Error('unavailable'); },
		async () => ({ live: { channels: [...stats(10).live.channels, ...stats(11).live.channels] } })
	]) {
		const f = fixture();
		const session = f.add('one');
		await f.monitor.poll();
		f.advance();
		f.read(read);
		await f.monitor.poll();
		assert.equal(f.monitor.take(session), false);
		f.advance();
		f.set(stats(11));
		await f.monitor.poll();
		assert.equal(f.monitor.take(session), false, 'recovery after a gap establishes a new baseline');
	}
});

test('late responses cannot produce a notice, but a changed started_at does not mask a switch', async () => {
	const f = fixture();
	const session = f.add('one');
	await f.monitor.poll();
	f.advance();
	f.read(async signal => {
		assert.ok(signal instanceof AbortSignal);
		f.advance(2000);
		return stats(11);
	});
	await f.monitor.poll();
	assert.equal(f.monitor.take(session), false);
	f.advance();
	f.set(stats(11));
	await f.monitor.poll();
	f.advance();
	f.set(stats(12, 456));
	await f.monitor.poll();
	assert.equal(f.monitor.take(session), true);
	assert.equal(f.monitor.take(session), false);
});

test('one missing poll preserves continuity and an ordinary reconnect stays quiet', async () => {
	for (const stream of [10, 11]) {
		const f = fixture();
		const session = f.add('one');
		await f.monitor.poll();
		f.advance();
		f.set({ live: { channels: [{ channel_id: channel, stream_id: 99, client_count: 0 }] } });
		await f.monitor.poll();
		assert.equal(f.monitor.take(session), false, 'a zero-client lingering row is absent');
		f.advance();
		f.set(stats(stream, 456));
		await f.monitor.poll();
		assert.equal(f.monitor.take(session), stream === 11);
		assert.equal(f.monitor.take(session), false);
	}
});

test('two consecutive absent polls clear the baseline', async () => {
	const f = fixture();
	const session = f.add('one');
	await f.monitor.poll();
	f.set({ live: { channels: [] } });
	for (let i = 0; i < 2; i++) {
		f.advance();
		await f.monitor.poll();
		assert.equal(f.monitor.take(session), false);
	}
	f.advance();
	f.set(stats(11));
	await f.monitor.poll();
	assert.equal(f.monitor.take(session), false);
});

test('one poll at a time and no polls for VOD or relay sessions', async () => {
	const f = fixture();
	f.add('vod', { live: false });
	f.add('relay', { relayLeaseId: 'lease' });
	await f.monitor.poll();
	assert.equal(f.calls(), 0);
	f.add('direct');
	let settle;
	f.read(() => new Promise(resolve => { settle = resolve; }));
	const pending = f.monitor.poll();
	await f.monitor.poll();
	assert.equal(f.calls(), 1);
	settle(stats(10));
	await pending;
	await f.monitor.poll();
	assert.equal(f.calls(), 1, 'the shared poll interval still applies');
});

test('notices expire and cannot move to a replacement session object', async () => {
	const f = fixture();
	const session = f.add('one');
	await f.monitor.poll();
	f.advance();
	f.set(stats(11));
	await f.monitor.poll();
	f.advance(20000);
	assert.equal(f.monitor.take(session), false);
	const replacement = f.add('one');
	assert.equal(f.monitor.take(replacement), false);
});

test('the heartbeat returns switching once, keeps owner checks, and still reports relay reconnects', async () => {
	const f = fixture();
	const one = f.add('one', { owner: 'owner' });
	const two = f.add('two', { owner: 'owner' });
	const relay = f.add('relay', { owner: 'owner', relayLeaseId: 'lease' });
	await f.monitor.poll();
	f.advance();
	f.set(stats(11));
	await f.monitor.poll();

	const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
	const handler = source.slice(source.indexOf('async function updateSession('), source.indexOf('if (features.live) setInterval'));
	const noop = () => {};
	const updateSession = vm.runInNewContext(handler + '\nupdateSession', {
		sessions: f.sessions, liveSwitchMonitor: f.monitor, terminalStopFor: noop,
		remoteControls: { guard: noop }, pausedPlayback: { observe: noop }, activity: { update: noop },
		accountLimits: { guard: noop, media: noop, heartbeat: noop }, sessionLimits: { touch: noop, media: noop },
		relayMediaService: { clientHeartbeat: noop, status: () => ({ leases: [{ leaseId: 'lease', resourceState: 'reconnecting' }] }) },
		isAdmin: () => false, report: noop,
		// The heartbeat records the ended/progress position through this helper,
		// which lives at module scope in server.mjs and is therefore not in this
		// sliced-function VM. Provide the real behaviour, not a noop.
		sessionPositionSeconds: session => { const seconds = Number(session?.position);
			return Number.isFinite(seconds) && seconds >= 0 ? seconds : 0; }
	});
	async function progress(session, owner = 'owner') {
		const result = {};
		const res = {
			status(code) { result.code = code; return this; },
			sendStatus(code) { result.code = code; },
			set(header, value) { result[header] = value; },
			json(body) { result.state = body.state; }
		};
		await updateSession({ params: { id: session.id }, jserverOwner: owner, body: { action: 'progress' } }, res);
		return result;
	}
	assert.deepEqual(await progress(one, 'other'), { code: 403 });
	const switching = { code: 200, 'Cache-Control': 'no-store', state: 'switching' };
	assert.deepEqual(await progress(one), switching);
	assert.deepEqual(await progress(one), { code: 204 });
	assert.deepEqual(await progress(two), switching);
	assert.deepEqual(await progress(relay), { code: 200, state: 'reconnecting' });
});
