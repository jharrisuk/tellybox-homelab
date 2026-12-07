import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createDirectPlayer } from '../dispatcharr-player.mjs';

// Fix 6: the reopen deadline covers the open phase only. A successful reopen's
// body must never be aborted by it, and an immediately empty body must count as
// a failed attempt instead of resetting the retry budget.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const block = bytes => new Uint8Array(bytes);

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

function scripted(chunks) {
	return { ok: true, body: { getReader() { let index = 0; return { read: async () => index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }, cancel: async () => {} }; } } };
}

// A body bound to the request signal like a fetch response: an abort errors the
// pending read. This is what made the old reconnect deadline kill a live body.
function pacedBody(signal, count, gapMs) {
	let controllerRef;
	let emitted = 0;
	const stream = new ReadableStream({
		start(controller) { controllerRef = controller; },
		pull(controller) {
			return new Promise(resolve => {
				setTimeout(() => {
					if (emitted >= count) { try { controller.close(); } catch {} return resolve(); }
					emitted++;
					try { controller.enqueue(block(2048)); } catch {}
					resolve();
				}, gapMs);
			});
		}
	});
	signal?.addEventListener('abort', () => {
		try { controllerRef.error(Object.assign(Error('aborted'), { name: 'AbortError' })); } catch {}
	}, { once: true });
	return stream;
}

function player({ reconnectDelays = [5, 5, 5], reconnectBudgetMs = 40, progressTimeoutMs = 5000 } = {}) {
	const child = fakeChild();
	let sequence = 0;
	const instance = createDirectPlayer({
		origin: 'http://127.0.0.1',
		probeFn: async () => ({ streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1280, height: 720 }, { codec_type: 'audio', index: 1 }], format: { bit_rate: '2000000' } }),
		spawnProcess: () => child,
		readPlaylist: async file => file.endsWith('index.m3u8')
			? '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:' + (++sequence) + '\n#EXTINF:2,\nsegment' + String(sequence).padStart(9, '0') + '.ts\n'
			: Buffer.from('segment'),
		progressTimeoutMs, watchdogMs: 10, reconnectDelays, reconnectBudgetMs
	});
	return { instance, child };
}

test('a reopened body keeps producing past the original reconnect deadline', async t => {
	// A 300ms open deadline, while the reopened body produces for ~600ms. The old
	// code attached AbortSignal.timeout(deadline) to the fetch, so it killed this
	// body mid-stream; the fixed code only bounds the open phase.
	const { instance, child } = player({ reconnectBudgetMs: 300 });
	let fed = 0;
	child.stdin.on('data', chunk => { fed += chunk.length; });
	let opens = 0;
	const states = [];
	const started = await instance.start({ id: 'a'.repeat(36) }, { quality: 4000000, onState: state => states.push(state),
		openStream: async signal => {
			opens++;
			return opens === 1 ? scripted([block(300 * 1024), block(1024)]) : { ok: true, body: pacedBody(signal, 30, 20) };
		} });
	t.after(() => started.stop());
	for (let waited = 0; waited < 2000 && states.length < 2; waited += 10) await sleep(10);
	assert.deepEqual(states, ['reconnecting', 'playing'], 'the reopen is marked playing once data arrives');
	// Wait until the old deadline (300ms after the reopen) has passed, then
	// require the body to keep producing after it.
	await sleep(400);
	const afterDeadline = fed;
	for (let waited = 0; waited < 3000 && fed <= afterDeadline + 2048 * 2; waited += 10) await sleep(10);
	assert.ok(fed > afterDeadline + 2048 * 2, 'the reopened body keeps feeding the encoder past the deadline');
	assert.equal(opens, 2, 'the open deadline never forced another reconnect');
	assert.equal(child.killed, '', 'the recovered session is not stopped');
});

test('an immediately empty reopen consumes the retry budget and never resumes progress', async t => {
	const { instance, child } = player({ reconnectDelays: [10, 10, 10], reconnectBudgetMs: 500 });
	let opens = 0, stopped = 0;
	const states = [];
	const started = await instance.start({ id: 'b'.repeat(36) }, { quality: 4000000, onState: state => states.push(state),
		onStopped: () => { stopped++; },
		openStream: async () => {
			opens++;
			if (opens === 1) return scripted([block(300 * 1024)]);
			// A channel that accepts the connection and ends immediately.
			return { ok: true, body: { getReader() { return { read: async () => ({ done: true }), cancel: async () => {} }; } } };
		} });
	t.after(() => started.stop());
	for (let waited = 0; waited < 3000 && stopped === 0; waited += 10) await sleep(10);
	assert.equal(stopped, 1, 'exhaustion uses the existing stop path');
	assert.equal(opens, 4, 'the initial open plus exactly three attempts');
	assert.deepEqual(states, ['reconnecting'], 'an empty body never marks the stream playing');
	assert.equal(child.killed, 'SIGTERM', 'the encoder is released');
});

test('a normal reopen with data resumes progress instead of tripping the stall watchdog', async t => {
	// The 700ms reopen gap is longer than the 500ms producer timeout, so only
	// tracker.resume() can keep the session alive once data arrives.
	const { instance, child } = player({ reconnectDelays: [700, 700, 700], reconnectBudgetMs: 1500, progressTimeoutMs: 500 });
	let opens = 0, stopped = 0;
	const states = [];
	const started = await instance.start({ id: 'c'.repeat(36) }, { quality: 4000000, onState: state => states.push(state),
		onStopped: () => { stopped++; },
		openStream: async signal => {
			opens++;
			return opens === 1 ? scripted([block(300 * 1024)]) : { ok: true, body: pacedBody(signal, 40, 20) };
		} });
	t.after(() => started.stop());
	for (let waited = 0; waited < 3000 && states.length < 2; waited += 10) await sleep(10);
	assert.deepEqual(states, ['reconnecting', 'playing']);
	for (let i = 0; i < 6; i++) {
		await sleep(40);
		assert.match(String(await started.read('index.m3u8')), /#EXTM3U/, 'the existing output keeps serving');
	}
	assert.equal(stopped, 0, 'a resumed stream is not reaped by the stall watchdog');
	assert.equal(child.killed, '');
});
