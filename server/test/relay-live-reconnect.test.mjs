import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createDirectPlayer, LIVE_RECONNECT_DELAYS, LIVE_RECONNECT_BUDGET_MS } from '../dispatcharr-player.mjs';
import { createMediaToken, controlHeaders } from '../relay-media/protocol.mjs';
import { createRelayMediaService } from '../relay-media/install.mjs';
import { createRelayWorker } from '../../relay/worker/worker.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fakeChild() {
	const child = new EventEmitter();
	child.stdin = new PassThrough();
	child.stderr = new PassThrough();
	child.exitCode = null;
	child.killed = '';
	child.kill = signal => {
		child.killed = signal;
		child.exitCode = 0;
		queueMicrotask(() => child.emit('close', 0));
	};
	return child;
}

const block = bytes => new Uint8Array(bytes);
// A scripted upstream: yields each chunk once, then ends.
function scripted(chunks) {
	return { ok: true, body: { getReader() { let i = 0; return { read: async () => i < chunks.length ? { done: false, value: chunks[i++] } : { done: true } }; } } };
}
// A reopened live upstream that keeps producing. The setImmediate pace keeps
// the fake reader on the macrotask queue like a real network read.
function endless(bytes = 1024) {
	const chunk = block(bytes);
	return { ok: true, body: { getReader() { return { read: async () => { await new Promise(resolve => setImmediate(resolve)); return { done: false, value: chunk }; } }; } } };
}

function player({ child = fakeChild(), playlist, timeout = 5000, reconnectDelays = [10, 20, 40], reconnectBudgetMs = LIVE_RECONNECT_BUDGET_MS } = {}) {
	let sequence = 0;
	const instance = createDirectPlayer({
		origin: 'http://127.0.0.1',
		probeFn: async () => ({ streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080 }, { codec_type: 'audio', index: 1 }], format: { bit_rate: '4000000' } }),
		spawnProcess: () => child,
		readPlaylist: async file => file.endsWith('index.m3u8') ? (typeof playlist === 'function' ? playlist(sequence++) : playlist || '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:' + (++sequence) + '\n#EXTINF:2,\nsegment000000001.ts\n') : Buffer.from('segment'),
		progressTimeoutMs: timeout,
		watchdogMs: 10,
		reconnectDelays,
		reconnectBudgetMs
	});
	return { instance, child };
}

test('the live reconnect budget is three attempts at 1s/2s/4s inside 15s', () => {
	assert.deepEqual(LIVE_RECONNECT_DELAYS, [1000, 2000, 4000]);
	assert.equal(LIVE_RECONNECT_BUDGET_MS, 15000);
	assert.ok(LIVE_RECONNECT_DELAYS.reduce((total, delay) => total + delay, 0) <= LIVE_RECONNECT_BUDGET_MS);
});

test('a live upstream end reopens the same channel and keeps the encoder and output alive', async t => {
	const { instance, child } = player({ timeout: 40, reconnectDelays: [60, 20, 40] });
	let fed = 0; child.stdin.on('data', chunk => { fed += chunk.length; });
	const opens = [], states = [];
	const started = await instance.start({ id: 'a'.repeat(36) }, {
		quality: 8000000, onState: state => states.push(state),
		openStream: async signal => {
			opens.push(signal);
			return opens.length === 1 ? scripted([block(300 * 1024), block(1024), block(1024)]) : endless();
		}
	});
	t.after(() => started.stop());
	// The 60ms reopen gap is longer than the 40ms producer timeout: only a
	// suspended watchdog keeps this session alive.
	for (let waited = 0; waited < 2000 && (opens.length < 2 || states.length < 2); waited += 10) await sleep(10);
	assert.equal(opens.length, 2, 'the end triggers exactly one bounded reopen');
	assert.deepEqual(states, ['reconnecting', 'playing']);
	assert.equal(child.killed, '', 'the reconnect must not stop the encoder');
	assert.equal(child.exitCode, null);
	const initialFed = 300 * 1024 + 2048;
	for (let waited = 0; waited < 2000 && fed <= initialFed; waited += 10) await sleep(10);
	assert.ok(fed > initialFed, 'the reopened input keeps feeding the same encoder');
	for (let i = 0; i < 6; i++) {
		await sleep(15);
		assert.match(String(await started.read('index.m3u8')), /#EXTM3U/, 'the existing HLS output keeps serving');
	}
	assert.equal(child.killed, '', 'the watchdog must not mistake the reconnect gap for a stall');
	await started.stop();
	assert.equal(child.killed, 'SIGTERM');
});

test('three failed reopens stop the session after the budget without leaking the encoder', async t => {
	const { instance, child } = player({});
	let opens = 0, stoppedCount = 0;
	const started = await instance.start({ id: 'b'.repeat(36) }, {
		quality: 8000000, onStopped: () => { stoppedCount++; },
		openStream: async () => {
			opens++;
			if (opens === 1) return scripted([block(300 * 1024)]);
			if (opens === 3) throw Error('upstream refused the reopen');
			return { ok: false, body: null };
		}
	});
	t.after(() => started.stop());
	for (let waited = 0; waited < 2000 && stoppedCount === 0; waited += 10) await sleep(10);
	assert.equal(stoppedCount, 1, 'exhaustion uses the existing stop path exactly once');
	assert.equal(opens, 4, 'the initial open plus exactly three bounded attempts');
	assert.equal(child.killed, 'SIGTERM', 'the encoder is released');
	await assert.rejects(() => started.read('index.m3u8'), error => error.status === 410);
	await started.stop();
	assert.equal(stoppedCount, 1, 'a late stop is a no-op');
});

test('the reconnect budget caps the attempts even when backoff remains', async t => {
	const { instance, child } = player({ reconnectDelays: [10, 20, 40], reconnectBudgetMs: 25 });
	let opens = 0, stoppedCount = 0;
	const started = await instance.start({ id: 'c'.repeat(36) }, {
		quality: 8000000, onStopped: () => { stoppedCount++; },
		openStream: async () => { opens++; return opens === 1 ? scripted([block(300 * 1024)]) : { ok: false, body: null }; }
	});
	t.after(() => started.stop());
	for (let waited = 0; waited < 2000 && stoppedCount === 0; waited += 10) await sleep(10);
	assert.equal(stoppedCount, 1);
	assert.equal(opens, 2, 'a 25ms budget only allows the first 10ms attempt');
	assert.equal(child.killed, 'SIGTERM');
});

test('a finite archive input ends without reconnecting', async t => {
	const { instance, child } = player({});
	let opens = 0; const states = [];
	const started = await instance.start({ id: 'd'.repeat(36) }, {
		finite: true, quality: 8000000, onState: state => states.push(state),
		openStream: async () => { opens++; return scripted([block(300 * 1024), block(1024)]); }
	});
	t.after(() => started.stop());
	await sleep(80);
	assert.equal(opens, 1, 'archive/catch-up style inputs never reopen');
	assert.deepEqual(states, []);
	assert.equal(child.killed, '', 'a finite end keeps the existing end-of-input behaviour');
	await started.stop();
	assert.equal(child.killed, 'SIGTERM');
});

test('the main fetcher input path keeps its existing end behaviour', async t => {
	const { instance, child } = player({});
	let fetches = 0; const states = [];
	const direct = createDirectPlayer({
		origin: 'http://127.0.0.1',
		fetcher: async () => { fetches++; return scripted([block(300 * 1024), block(1024)]); },
		probeFn: async () => ({ streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080 }, { codec_type: 'audio', index: 1 }], format: {} }),
		spawnProcess: () => child,
		readPlaylist: async file => file.endsWith('index.m3u8') ? '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2,\nsegment000000001.ts\n' : Buffer.from('segment'),
		progressTimeoutMs: 5000, watchdogMs: 10
	});
	const started = await direct.start({ id: 'e'.repeat(36) }, { quality: 8000000, onState: state => states.push(state) });
	t.after(() => started.stop());
	await sleep(80);
	assert.equal(fetches, 1, 'without the relay openStream seam the input is not reopened');
	assert.deepEqual(states, []);
	assert.equal(child.killed, '');
	await started.stop();
});

test('the worker keeps heartbeating and reports reconnecting while the live input reopens', async t => {
	let now = 1_000_000;
	const main = generateKeyPairSync('ed25519'), workerKeys = generateKeyPairSync('ed25519');
	const heartbeatBodies = [];
	let emitState = null;
	const players = { start: async session => {
		emitState = session.options.onState;
		return { read: async file => file.endsWith('.m3u8') ? Buffer.from('#EXTM3U\n#EXTINF:2,\nsegment0.ts\n') : Buffer.from('segment-bytes'),
			stop: async () => {}, diagnostics: () => '' };
	} };
	const worker = createRelayWorker({ workerId: 'worker-1', mainControlPublicKey: main.publicKey, mainMediaPublicKey: main.publicKey,
		workerPrivateKey: workerKeys.privateKey, players, upstream: { health: async () => true }, clock: () => now,
		heartbeatEnabled: false, mainHeartbeatUrl: 'https://main.example/internal/worker/heartbeat',
		fetcher: async (url, options) => { heartbeatBodies.push(JSON.parse(options.body)); return new Response(JSON.stringify({ instructions: [] }), { status: 200 }); } });
	const media = worker.mediaServer(), control = worker.controlServer();
	media.listen(0, '127.0.0.1'); control.listen(0, '127.0.0.1');
	await Promise.all([once(media, 'listening'), once(control, 'listening')]);
	t.after(async () => { await worker.close(); media.closeAllConnections?.(); control.closeAllConnections?.(); media.close(); control.close(); });
	const leaseId = 'lease-live-1', sessionId = 'session-1', itemId = 'dispatch-live-' + 'a'.repeat(36);
	const token = createMediaToken(main.privateKey, { aud: 'worker-1', leaseId, sessionId, itemId, mode: 'live', generation: 1,
		resources: ['hls', 'segment'], exp: Math.floor(now / 1000) + 21600, jti: 'jti-live' });
	const body = { workerId: 'worker-1', leaseId, sessionId, itemId, mode: 'live', generation: 1, grantSeconds: 45,
		modeParameters: { channelId: 'b'.repeat(36) }, quality: 8000000, capability: token, hardEndsAt: now + 21600000 };
	const prepared = await (await fetch('http://127.0.0.1:' + control.address().port + '/internal/worker/prepare', { method: 'POST',
		headers: { 'content-type': 'application/json', ...controlHeaders(main.privateKey, { method: 'POST', path: '/internal/worker/prepare', body, now }) },
		body: JSON.stringify(body) })).json();
	const mediaUrl = 'http://127.0.0.1:' + media.address().port;
	assert.match(await (await fetch(mediaUrl + prepared.sessionUrl)).text(), /segment0\.ts/);
	assert.equal(typeof emitState, 'function', 'the live player state callback is wired through the worker');
	assert.equal(worker.status().sessions[0].state, 'active');
	emitState('reconnecting');
	assert.equal(worker.status().sessions[0].state, 'reconnecting');
	assert.match(await (await fetch(mediaUrl + prepared.sessionUrl)).text(), /segment0\.ts/, 'media keeps serving during the reconnect');
	assert.equal((await worker.heartbeat()).ok, true);
	assert.equal(heartbeatBodies.at(-1).leases[0].resourceState, 'reconnecting');
	now += 10000;
	assert.equal((await worker.heartbeat()).ok, true, 'heartbeats continue inside the reconnect budget');
	assert.equal(heartbeatBodies.at(-1).leases[0].resourceState, 'reconnecting');
	emitState('playing');
	assert.equal(worker.status().sessions[0].state, 'active');
	await worker.heartbeat();
	assert.equal(heartbeatBodies.at(-1).leases[0].resourceState, 'active');
});

test('the manager stores the worker resourceState on the lease and keeps renewing through a reconnect', async t => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'relay-live-reconnect-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	let now = 1_000_000;
	const accountKey = 'person:' + 'a'.repeat(32);
	const accountLimits = { key: () => accountKey, status: () => ({ minutes: 0, seconds: 0, dailyMinutes: 0, dailySeconds: 0 }), charge: () => {} };
	const fetcher = async () => new Response(JSON.stringify({ workerSessionId: 'ws-1', sessionUrl: '/relay-media/v1/s/v1.fixture/index.m3u8',
		method: 'Transcode', duration: 0, audio: [], subtitles: [], subtitleIndex: -1, position: 0 }), { status: 200 });
	const service = createRelayMediaService({ directory, accountLimits, clock: () => now, fetcher, publicOrigin: 'https://watch.example.test' });
	const enrolment = service.registry.createEnrolment();
	const workerKeys = generateKeyPairSync('ed25519');
	service.registry.enrol({ token: enrolment.token, workerId: 'relay-worker-1', publicKey: workerKeys.publicKey.export({ type: 'spki', format: 'pem' }),
		controlUrl: 'http://127.0.0.1:18087', mediaPrefix: '/relay-media', version: '0.26.15', capabilities: ['live'] });
	service.approve('relay-worker-1');
	service.manager.workerHeartbeat({ workerId: 'relay-worker-1', body: { bytesOutTotal: 0, leases: [] } });
	const prepared = await service.prepare({ session: { id: 'session-1' }, viewer: { key: accountKey }, itemId: 'dispatch-live-' + 'a'.repeat(36),
		mode: 'live', params: { channelId: 'b'.repeat(36) }, quality: 8000000, onRelease: () => {} });
	const heartbeat = resourceState => service.manager.workerHeartbeat({ workerId: 'relay-worker-1',
		body: { bytesOutTotal: 0, leases: [{ leaseId: prepared.leaseId, seq: 1, bytesOutTotal: 10, resourceState }] } });
	let result = heartbeat('reconnecting');
	assert.equal(service.manager.leases.get(prepared.leaseId).resourceState, 'reconnecting');
	assert.equal(service.manager.status().leases.find(item => item.leaseId === prepared.leaseId).resourceState, 'reconnecting');
	assert.equal(result.instructions.find(item => item.leaseId === prepared.leaseId).action, 'renew', 'a short reconnect keeps the grant renewing');
	// The 15s reconnect budget fits inside the client heartbeat window; the lease survives.
	now += 10000;
	service.manager.clientHeartbeat(prepared.leaseId);
	result = heartbeat('reconnecting');
	assert.equal(result.instructions.find(item => item.leaseId === prepared.leaseId).action, 'renew');
	assert.equal(service.manager.leases.has(prepared.leaseId), true);
	heartbeat('active');
	assert.equal(service.manager.leases.get(prepared.leaseId).resourceState, 'active');
	assert.equal(service.manager.status().leases.find(item => item.leaseId === prepared.leaseId).resourceState, 'active');
	// Only bounded strings are stored; other shapes keep the last known state.
	heartbeat(42);
	assert.equal(service.manager.leases.get(prepared.leaseId).resourceState, 'active');
	heartbeat('x'.repeat(200));
	assert.equal(service.manager.leases.get(prepared.leaseId).resourceState.length, 32);
	await service.manager.stop(prepared.leaseId);
});
