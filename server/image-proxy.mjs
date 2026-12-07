const cancelled = reason => reason || Object.assign(Error('Image request closed.'), { name: 'AbortError' });

function sendImageError(res, status, error) {
	if (res.headersSent) { res.destroy(); return; }
	res.setHeader('Cache-Control', 'no-store');
	res.removeHeader?.('ETag');
	res.setHeader('Content-Type', 'application/json; charset=utf-8');
	// end avoids Express generating a new validator for the error body.
	res.status(status).end(JSON.stringify({ error }));
}

// Wait for one outcome and detach all the competing listeners before continuing.
function waitForDrain(res, signal) {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			res.off('drain', drained);
			res.off('close', closed);
			res.off('error', failed);
			signal?.removeEventListener('abort', closed);
		};
		const drained = () => { cleanup(); resolve(true); };
		const closed = () => { cleanup(); resolve(false); };
		const failed = error => { cleanup(); reject(error); };
		res.once('drain', drained);
		res.once('close', closed);
		res.once('error', failed);
		signal?.addEventListener('abort', closed, {once:true});
		if (signal?.aborted || res.destroyed) closed();
	});
}

// Copy an image body without leaving a rejected web stream unobserved. A fetch
// timeout can reject the body after headers have gone; report that once and settle
// the response instead of letting an unhandled Readable error end the process.
export async function sendImageBody(body, res, { signal, maxBytes = 5 * 1024 * 1024, label = 'Image', logger = console } = {}) {
	if (!body) { if (!res.writableEnded) res.end(); return; }
	const reader = body.getReader();
	let finished = false, aborted = false;
	const onAbort = () => { aborted = true; void reader.cancel(cancelled(signal?.reason)).catch(() => {}); };
	if (signal?.aborted) onAbort();
	else signal?.addEventListener('abort', onAbort, { once: true });
	try {
		let total = 0;
		for (;;) {
			if (aborted) break;
			const { done, value } = await reader.read();
			if (done) { finished = true; break; }
			total += value.byteLength;
			if (total > maxBytes) throw Object.assign(Error('Image is too large.'), { status: 413 });
			if (!res.write(Buffer.from(value))) {
				if (!await waitForDrain(res, signal)) { aborted = true; break; }
			}
		}
		if (aborted) {
			if (!res.destroyed && !res.writableEnded) {
				sendImageError(res, 504, 'The image request timed out.');
			}
			if (signal?.reason?.name === 'TimeoutError') logger?.error?.(`${label} proxy timed out:`, signal.reason.name);
			return;
		}
		if (!res.writableEnded) res.end();
	} catch (error) {
		const timedOut = error?.name === 'TimeoutError' || signal?.reason?.name === 'TimeoutError';
		const status = error?.status || (timedOut || signal?.aborted ? 504 : 502);
		if (!res.destroyed && !res.writableEnded) {
			sendImageError(res, status, status === 413 ? 'Image is too large.' : status === 504 ? 'The image request timed out.' : 'The image could not be loaded.');
		}
		// Client disconnects are normal; real body failures must still be visible.
		if (!signal?.aborted || timedOut) logger?.error?.(`${label} proxy failed:`, error?.name || 'Error');
	} finally {
		signal?.removeEventListener('abort', onAbort);
		if (!finished) await reader.cancel().catch(() => {});
	}
}

// Shared route for the artwork endpoints. Validation stays with each caller so
// only a permitted image type and size reaches the response.
//
// `onSuccess` runs only after the upstream body passed the status, type and
// declared-size checks, so a caller can attach a validator (ETag) that an
// error response can never inherit.
export async function proxyImage(res, {
	url, headers = {}, maxBytes = 5 * 1024 * 1024, timeoutMs = 15000, cache = 'private, no-store',
	allow = /^image\//i, notFound = 404, label = 'Image', logger = console, fetchImpl = fetch, fallbackType = '',
	onSuccess = null,
} = {}) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(Object.assign(Error('Image request timed out.'), { name: 'TimeoutError' })), timeoutMs);
	const close = () => controller.abort(Object.assign(Error('Image request closed.'), { name: 'AbortError' }));
	res.on?.('close', close);
	try {
		const response = await fetchImpl(url, { redirect: 'error', signal: controller.signal, headers });
		const type = response.headers.get('content-type') || fallbackType;
		if (!response.ok || !allow.test(type)) {
			await response.body?.cancel().catch(() => {});
			// An upstream failure is never cacheable and must not carry a validator.
			return sendImageError(res, notFound, 'The image could not be loaded.');
		}
		const length = Number(response.headers.get('content-length'));
		if (Number.isFinite(length) && length > maxBytes) {
			await response.body?.cancel().catch(() => {});
			return sendImageError(res, 413, 'Image is too large.');
		}
		if (typeof onSuccess === 'function') onSuccess(res, response);
		res.set('Cache-Control', cache).type(type);
		await sendImageBody(response.body, res, { signal: controller.signal, maxBytes, label, logger });
	} catch (error) {
		if (res.destroyed || res.writableEnded) return;
		const timedOut = error?.name === 'TimeoutError' || controller.signal.reason?.name === 'TimeoutError';
		logger?.error?.(`${label} request failed:`, error?.name || 'Error');
		sendImageError(res, timedOut ? 504 : 502, timedOut ? 'The image request timed out.' : 'The image could not be loaded.');
	} finally {
		clearTimeout(timer);
		res.off?.('close', close);
	}
}
