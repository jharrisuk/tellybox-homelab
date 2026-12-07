import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync } from 'node:fs';
import { createDirectPlayer, LIVE_ENCODER_IDLE_MS, liveEncoderIdleMs } from '../dispatcharr-player.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const CHANNEL = 'a'.repeat(36);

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

function body(bytes = 600 * 1024) {
	const chunk = new Uint8Array(bytes);
	return { ok: true, body: { getReader() { let done = false; return { read: async () => done ? { done: true } : (done = true, { done: false, value: chunk }) }; } } };
}

function player({ playlist = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2,\nsegment000000001.ts\n', readSegment = async () => Buffer.from('segment-bytes'), progressTimeoutMs = 5000, encoderIdleMs, watchdogMs = 10, events = [] } = {}) {
	const child = fakeChild();
	const calls = [];
	const instance = createDirectPlayer({
		origin: 'http://127.0.0.1',
		fetcher: async () => body(),
		probeFn: async () => ({ streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080 }, { codec_type: 'audio', index: 1 }], format: { bit_rate: '4000000' } }),
		spawnProcess: (command, args, options) => { calls.push({ command, args, options }); return child; },
		readPlaylist: async file => file.endsWith('index.m3u8') ? playlist : readSegment(file),
		progressTimeoutMs,
		watchdogMs,
		encoderIdleMs,
		logEvent: event => events.push(event)
	});
	return { instance, child, calls, events };
}

async function waitFor(predicate, ms = 2000) {
	for (let waited = 0; waited < ms; waited += 10) {
		if (predicate()) return true;
		await sleep(10);
	}
	return predicate();
}

test('the idle ceiling defaults to 120s and accepts a positive override', () => {
	assert.equal(LIVE_ENCODER_IDLE_MS, 120000);
	assert.equal(liveEncoderIdleMs(''), LIVE_ENCODER_IDLE_MS);
	assert.equal(liveEncoderIdleMs('45000'), 45000);
	assert.equal(liveEncoderIdleMs('nope'), LIVE_ENCODER_IDLE_MS);
	assert.equal(liveEncoderIdleMs(-1), LIVE_ENCODER_IDLE_MS);
});

// The leak: a paused or frozen app keeps polling index.m3u8, which used to
// refresh the watchdog's lastRead forever. Playlist polls must now count for
// nothing; only a served segment extends the encoder's life.
test('playlist polling alone stops the encoder at the idle ceiling', async () => {
	const events = [];
	const { instance, child, calls } = player({ encoderIdleMs: 80, events });
	const started = await instance.start({ id: CHANNEL }, { quality: 8000000 });
	const directory = calls[0].options.cwd;
	assert.equal(existsSync(directory), true, 'the temp HLS directory exists while encoding');

	for (let waited = 0; waited < 2000 && !child.killed; waited += 20) {
		try { await started.read('index.m3u8'); } catch { break; }
		await sleep(20);
	}

	assert.equal(child.killed, 'SIGTERM', 'playlist polls must not keep the encoder alive');
	assert.equal(await waitFor(() => !existsSync(directory)), true, 'the stopped job removes its temp directory');
	await assert.rejects(() => started.read('index.m3u8'), error => error.status === 410);

	const startedEvents = events.filter(event => event.event === 'live_encoder_started');
	assert.equal(startedEvents.length, 1, 'the encoder start is logged exactly once');
	assert.equal(startedEvents[0].channelId, CHANNEL);

	const stoppedEvents = events.filter(event => event.event === 'live_encoder_stopped');
	assert.equal(stoppedEvents.length, 1, 'the encoder stop is logged exactly once');
	assert.equal(stoppedEvents[0].reason, 'no_segments');
	assert.equal(stoppedEvents[0].channelId, CHANNEL);
	assert.ok(stoppedEvents[0].durationMs >= 80, 'the logged duration covers the idle window');

	// Stopping again after the watchdog expiry is a no-op.
	await started.stop();
	assert.equal(events.filter(event => event.event === 'live_encoder_stopped').length, 1);
});

test('segment reads inside the window keep the encoder alive', async () => {
	const events = [];
	const { instance, child } = player({ encoderIdleMs: 120, events });
	const started = await instance.start({ id: CHANNEL }, { quality: 8000000 });

	// Total elapsed time is well past the ceiling; only segment reads can keep
	// the encoder alive here.
	for (let i = 0; i < 7; i++) {
		assert.match(String(await started.read('segment000000001.ts')), /segment/);
		await sleep(30);
	}
	assert.equal(child.killed, '', 'segment reads refresh playback liveness');
	assert.equal(events.some(event => event.event === 'live_encoder_stopped'), false);
	assert.match(String(await started.read('index.m3u8')), /#EXTM3U/, 'playback is still live');

	await started.stop();
	assert.equal(child.killed, 'SIGTERM', 'a normal client stop still terminates the encoder');
});

test('a HEAD probe on a segment does not extend the encoder', async () => {
	const events = [];
	const { instance, child } = player({ encoderIdleMs: 80, events });
	const started = await instance.start({ id: CHANNEL }, { quality: 8000000 });

	// HEAD returns metadata only; the body is never served to the client, so it
	// must not count as playback even though readFile produced the bytes.
	for (let waited = 0; waited < 2000 && !child.killed; waited += 15) {
		try {
			const body = await started.read('segment000000001.ts', { head: true });
			assert.ok(body.length > 0);
		} catch { break; }
		await sleep(15);
	}
	assert.equal(child.killed, 'SIGTERM', 'a HEAD probe must not keep the encoder alive');
	assert.equal(events.find(event => event.event === 'live_encoder_stopped').reason, 'no_segments');
	await started.stop();
});

test('a zero-byte segment does not extend the encoder', async () => {
	const events = [];
	const { instance, child } = player({ encoderIdleMs: 80, events, readSegment: async () => Buffer.alloc(0) });
	const started = await instance.start({ id: CHANNEL }, { quality: 8000000 });

	for (let waited = 0; waited < 2000 && !child.killed; waited += 15) {
		try {
			const body = await started.read('segment000000001.ts');
			assert.equal(body.length, 0);
		} catch { break; }
		await sleep(15);
	}
	assert.equal(child.killed, 'SIGTERM', 'an empty segment body is not playback');
	assert.equal(events.find(event => event.event === 'live_encoder_stopped').reason, 'no_segments');
	await started.stop();
});

test('a segment read that fails does not refresh playback liveness', async () => {
	const events = [];
	const { instance, child } = player({
		encoderIdleMs: 80,
		events,
		readSegment: async () => { throw Object.assign(new Error('This TV segment has expired.'), { status: 410, code: 'ENOENT' }); }
	});
	const started = await instance.start({ id: CHANNEL }, { quality: 8000000 });
	for (let waited = 0; waited < 2000 && !child.killed; waited += 15) {
		try { await started.read('segment000000001.ts'); } catch {}
		await sleep(15);
	}
	assert.equal(child.killed, 'SIGTERM', 'only a segment that is actually served proves playback');
	assert.equal(events.find(event => event.event === 'live_encoder_stopped').reason, 'no_segments');
	await started.stop();
});

test('a leaked job that is only polled stops at the ceiling in one pass', async () => {
	const events = [];
	const { instance, child } = player({ encoderIdleMs: 60, events });
	const started = await instance.start({ id: CHANNEL }, { quality: 8000000 });

	// One segment is served, then the client goes quiet except for playlist
	// polls: the ceiling is measured from the last segment, not from the last
	// request of any kind.
	await started.read('segment000000001.ts');
	const firstSegmentAt = Date.now();
	while (!child.killed && Date.now() - firstSegmentAt < 2000) {
		try { await started.read('index.m3u8'); } catch { break; }
		await sleep(15);
	}
	assert.equal(child.killed, 'SIGTERM');
	assert.ok(Date.now() - firstSegmentAt >= 60);
	const stopped = events.find(event => event.event === 'live_encoder_stopped');
	assert.equal(stopped.reason, 'no_segments');
	await started.stop();
});
