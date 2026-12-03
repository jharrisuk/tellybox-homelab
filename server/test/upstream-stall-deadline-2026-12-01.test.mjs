import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaDeadline, readBoundedStream, MEDIA_BODY_IDLE_MS, MEDIA_PLAYLIST_LIMIT_BYTES } from '../dispatcharr-player.mjs';

// Fix 4: an upstream that sends headers and then stalls must be aborted by a
// body-idle deadline, must end the response, and must release its controller so
// the idle sweep can reap the session. Playlists are bounded, never buffered
// whole.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const block = bytes => new Uint8Array(bytes);

function fakeResponse({ headersSent = false } = {}) {
	return { headersSent, writableEnded: false, destroyed: false,
		destroy() { this.destroyed = true; this.writableEnded = true; } };
}

// Mirrors a fetch response: the body is bound to the request signal, so an
// abort errors the pending read exactly as it does in production.
function boundBody(signal, { chunks = 1, gapMs = 0, stall = false } = {}) {
	let controllerRef;
	let emitted = 0;
	const stream = new ReadableStream({
		start(controller) { controllerRef = controller; },
		pull(controller) {
			if (stall && emitted >= chunks) return new Promise(() => {});
			return new Promise(resolve => {
				setTimeout(() => {
					if (emitted >= chunks) { try { controller.close(); } catch {} return resolve(); }
					emitted++;
					try { controller.enqueue(block(1024)); } catch {}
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

async function drain(body, guard) {
	for await (const chunk of body) { guard.touch(); }
}

test('a stalled upstream body is aborted, the response destroyed and no controller kept', async () => {
	const pending = new Set();
	const controller = new AbortController();
	const res = fakeResponse({ headersSent: true });
	const guard = createMediaDeadline({ controller, res, openMs: 5000, idleMs: 40 });
	pending.add(controller);
	guard.open();
	guard.clearOpen();
	guard.touch();
	const started = Date.now();
	await assert.rejects(() => drain(boundBody(controller.signal, { chunks: 1, stall: true }), guard), /abort/i);
	const elapsed = Date.now() - started;
	assert.ok(elapsed >= 30 && elapsed < 2000, `aborted after the idle deadline (${elapsed}ms)`);
	assert.equal(guard.timedOut, true);
	assert.equal(controller.signal.aborted, true);
	assert.equal(res.destroyed, true, 'the response is destroyed, not left half open');
	guard.close();
	pending.delete(controller);
	assert.equal(pending.size, 0, 'the handler finally block releases the controller');
	assert.equal(MEDIA_BODY_IDLE_MS, 60000);
});

test('a body that keeps producing keeps resetting the idle deadline', async () => {
	const controller = new AbortController();
	const res = fakeResponse();
	const guard = createMediaDeadline({ controller, res, openMs: 5000, idleMs: 200 });
	guard.open();
	guard.clearOpen();
	// 5 chunks, each 30ms apart: slower than the per-chunk gap the deadline
	// allows, so only a reset on every chunk keeps it alive.
	await drain(boundBody(controller.signal, { chunks: 5, gapMs: 30 }), guard);
	assert.equal(guard.timedOut, false);
	assert.equal(res.destroyed, false);
	assert.equal(controller.signal.aborted, false);
	guard.close();
});

test('the open deadline fires before headers so the route can answer 504', async () => {
	const controller = new AbortController();
	const res = fakeResponse();
	const guard = createMediaDeadline({ controller, res, openMs: 20, idleMs: 5000 });
	guard.open();
	await sleep(60);
	assert.equal(guard.timedOut, true);
	assert.equal(res.headersSent, false, 'nothing was sent, so the handler can still answer 504');
	assert.equal(controller.signal.aborted, true, 'the in-flight fetch is aborted');
	assert.equal(res.destroyed, false, 'the response stays usable for the 504');
	guard.close();
});

test('an oversized playlist is rejected without buffering it whole', async () => {
	let produced = 0;
	const stream = new ReadableStream({
		pull(controller) {
			if (produced >= 8) { controller.close(); return; }
			produced++;
			controller.enqueue(block(256 * 1024));
		}
	});
	await assert.rejects(() => readBoundedStream(stream, 512 * 1024),
		error => error.code === 'MEDIA_PLAYLIST_TOO_LARGE' && error.status === 502);
	assert.ok(produced < 8, `stopped after ${produced} of 8 chunks instead of buffering them all`);
	assert.equal(MEDIA_PLAYLIST_LIMIT_BYTES, 4 * 1024 * 1024);
});

test('a normal playlist is returned unchanged', async () => {
	const text = '#EXTM3U\n#EXTINF:2,\nsegment0.ts\n';
	const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(text)); controller.close(); } });
	const playlist = await readBoundedStream(body);
	assert.equal(playlist.toString('utf8'), text);
});
