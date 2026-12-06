import zlib from 'node:zlib';

/**
 * Response compression for the Tellybox web server.
 *
 * There is no compression dependency in the stack (express 5 only), so this is
 * a small, explicit middleware built on node:zlib. It negotiates gzip/brotli
 * from `Accept-Encoding`, compresses only text-like bodies above a threshold,
 * and leaves every other response byte-identical:
 *
 * - images, video, audio and any non-text type are never compressed;
 * - Range/`Content-Range` responses are never compressed, so byte ranges and
 *   the media proxy keep working exactly as before;
 * - HEAD, 204 and 304 responses carry no compressed body;
 * - a response that already has a `Content-Encoding` (for example an upstream
 *   body that is already encoded) is passed through untouched;
 * - `Cache-Control: no-transform` is honoured.
 *
 * Compressible responses always receive `Vary: Accept-Encoding`, including
 * the ones below the threshold that are sent identity-encoded, so a shared
 * cache can never mix encodings. The compressed body is streamed through
 * zlib, so a large file does not have to be buffered in memory.
 */

export const DEFAULT_THRESHOLD = 1024;

// text/* except server-sent events; the JSON/JS/XML application types the app
// actually serves; SVG is text and compresses well.
const COMPRESSIBLE = /^(?:text\/(?!event-stream(?:;|$))[^;]+|application\/(?:javascript|json|manifest\+json|xml|xhtml\+xml)|image\/svg\+xml)(?:;|$)/i;

export function isCompressibleType(value) {
	return COMPRESSIBLE.test(String(value || ''));
}

export function parseAcceptEncoding(value = '') {
	const accepted = new Map();
	for (const part of String(value || '').split(',')) {
		const [rawName, ...params] = part.trim().split(';');
		const name = rawName.trim().toLowerCase();
		if (!name) continue;
		let q = 1;
		for (const param of params) {
			const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param);
			if (match) q = Number(match[1]);
		}
		accepted.set(name, Number.isFinite(q) ? Math.max(0, Math.min(1, q)) : 0);
	}
	return accepted;
}

// Prefer brotli when the client can take it (it is normally only advertised
// over TLS, so plain-HTTP clients keep getting gzip or identity), otherwise
// gzip. `identity` is the implicit fallback: an empty result means "send it
// as-is", never "fail the request".
export function pickEncoding(header, { brotli = true } = {}) {
	const accepted = parseAcceptEncoding(header);
	const gzip = Math.max(accepted.get('gzip') ?? 0, accepted.get('x-gzip') ?? 0);
	const br = brotli ? (accepted.get('br') ?? 0) : 0;
	if (br > 0 && br >= gzip) return 'br';
	if (gzip > 0) return 'gzip';
	return '';
}

function headerValue(headers, name) {
	if (!headers || typeof headers !== 'object') return undefined;
	const lower = String(name).toLowerCase();
	if (Array.isArray(headers)) {
		for (const pair of headers) {
			if (Array.isArray(pair) && String(pair[0]).toLowerCase() === lower) return pair[1];
		}
		return undefined;
	}
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lower) return headers[key];
	}
	return undefined;
}

function addVary(res, value) {
	if (typeof res.vary === 'function') { res.vary(value); return; }
	const existing = String(res.getHeader('Vary') || '');
	const parts = existing.split(',').map(part => part.trim()).filter(Boolean);
	if (!parts.some(part => part.toLowerCase() === value.toLowerCase())) parts.push(value);
	res.setHeader('Vary', parts.join(', '));
}

function toBuffer(chunk, encoding) {
	if (Buffer.isBuffer(chunk)) return chunk;
	if (chunk instanceof Uint8Array) return Buffer.from(chunk);
	return Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
}

function negotiated(res, req) {
	if (res.headersSent) return false;
	if (res.getHeader('Content-Encoding')) return false;
	if (req.headers?.range) return false;
	if (res.getHeader('Content-Range')) return false;
	if (String(res.getHeader('Cache-Control') || '').toLowerCase().includes('no-transform')) return false;
	return true;
}

export function createCompression({
	threshold = DEFAULT_THRESHOLD,
	brotli = true,
	gzipOptions = {},
	brotliOptions = {},
	logger = console,
} = {}) {
	const minBytes = Math.max(0, Number(threshold) || DEFAULT_THRESHOLD);
	return function compression(req, res, next) {
		// No body to encode on these methods, and a HEAD must report the same
		// identity length a GET would, so neither takes part in negotiation.
		if (req.method === 'HEAD' || req.method === 'OPTIONS') return next();
		const encoding = pickEncoding(req.headers?.['accept-encoding'], { brotli });
		if (!encoding) return next();

		const originalWrite = res.write;
		const originalEnd = res.end;
		const originalWriteHead = res.writeHead;
		let mode = ''; // '' = undecided, 'compress', 'pass'
		let compressor = null;
		let finished = false;
		let endCallback = null;

		const restore = () => {
			res.write = originalWrite;
			res.end = originalEnd;
			res.writeHead = originalWriteHead;
		};

		const startCompression = () => {
			mode = 'compress';
			// Set the negotiated headers on the response as well as in any header
			// object the caller is about to hand to writeHead.
			res.removeHeader('Content-Length');
			res.setHeader('Content-Encoding', encoding);
			addVary(res, 'Accept-Encoding');
			compressor = encoding === 'br'
				? zlib.createBrotliCompress({
					params: {
						[zlib.constants.BROTLI_PARAM_QUALITY]: 4,
						[zlib.constants.BROTLI_PARAM_SIZE_HINT]: 0,
						...brotliOptions,
					},
				})
				: zlib.createGzip({ level: 6, ...gzipOptions });
			compressor.on('data', chunk => {
				// Backpressure is deliberately not propagated: zlib owns the
				// write buffer and callers of res.write (send, res.json) treat a
				// false return as "wait for drain", which this wrapper would have
				// to synthesise. Text bodies are small and bounded in practice.
				originalWrite.call(res, chunk);
			});
			compressor.on('error', error => {
				logger?.error?.('Compression failed:', error?.name || 'Error');
				try { res.destroy(); } catch { /* already gone */ }
			});
			compressor.on('drain', () => {
				if (!res.writableEnded) res.emit('drain');
			});
			compressor.on('end', () => {
				if (res.writableEnded) return;
				originalEnd.call(res, endCallback || undefined);
			});
			res.on('close', () => {
				if (compressor && !compressor.destroyed) compressor.destroy();
			});
		};

		const typeIsCompressible = () => isCompressibleType(res.getHeader('Content-Type'));
		const lengthOf = () => {
			const raw = res.getHeader('Content-Length');
			if (raw === undefined || raw === null || raw === '') return null;
			const value = Number(raw);
			return Number.isFinite(value) ? value : null;
		};
		const statusAllowsBody = () => {
			const status = Number(res.statusCode || 200);
			return status >= 200 && status !== 204 && status !== 304 && status !== 206;
		};

		const decide = (chunk) => {
			if (mode) return mode;
			if (!negotiated(res, req) || !statusAllowsBody() || !typeIsCompressible()) {
				mode = 'pass';
				return mode;
			}
			// The type is negotiable, so every variant must carry Vary, even the
			// identity one sent because the body is too small.
			addVary(res, 'Accept-Encoding');
			const declared = lengthOf();
			const size = declared !== null ? declared : (chunk ? chunk.length : 0);
			mode = size >= minBytes ? 'compress' : 'pass';
			if (mode === 'compress') startCompression();
			return mode;
		};

		// express.static/send and res.sendFile call res.writeHead() explicitly
		// before streaming, which makes headersSent true before the first body
		// write. Decide there as well, using the headers that are about to be
		// sent, and rewrite them in place.
		const decideFromHeaders = (status, headers) => {
			if (mode) return mode;
			if (req.headers?.range) { mode = 'pass'; return mode; }
			if (headerValue(headers, 'content-encoding') || res.getHeader('Content-Encoding')) { mode = 'pass'; return mode; }
			if (headerValue(headers, 'content-range') || res.getHeader('Content-Range')) { mode = 'pass'; return mode; }
			const control = String(headerValue(headers, 'cache-control') ?? res.getHeader('Cache-Control') ?? '');
			if (control.toLowerCase().includes('no-transform')) { mode = 'pass'; return mode; }
			const code = Number(status ?? res.statusCode ?? 200);
			if (!(code >= 200 && code !== 204 && code !== 304 && code !== 206)) { mode = 'pass'; return mode; }
			const type = headerValue(headers, 'content-type') ?? res.getHeader('Content-Type');
			if (!isCompressibleType(type)) { mode = 'pass'; return mode; }
			const rawLength = headerValue(headers, 'content-length') ?? res.getHeader('Content-Length');
			const declared = rawLength === undefined || rawLength === null || rawLength === '' ? null : Number(rawLength);
			if (declared !== null && (!Number.isFinite(declared) || declared < minBytes)) { mode = 'pass'; return mode; }
			mode = 'compress';
			startCompression();
			applyHeaders(headers);
			return mode;
		};

		const applyHeaders = (headers) => {
			const object = headers && typeof headers === 'object' && !Array.isArray(headers) ? headers : null;
			if (!object) return;
			// startCompression already set the response headers. Mirror them into the
			// object writeHead is about to send so Node cannot re-add the identity
			// Content-Length, and merge any caller-supplied Vary (CORS `Origin`).
			const parts = [String(res.getHeader('Vary') || ''), String(headerValue(object, 'vary') || '')]
				.join(',').split(',').map(part => part.trim()).filter(Boolean);
			if (!parts.some(part => part.toLowerCase() === 'accept-encoding')) parts.push('Accept-Encoding');
			res.setHeader('Vary', parts.join(', '));
			for (const key of Object.keys(object)) {
				const lower = key.toLowerCase();
				if (lower === 'content-length') delete object[key];
				else if (lower === 'content-encoding') object[key] = encoding;
				else if (lower === 'vary') object[key] = res.getHeader('Vary');
			}
		};

		res.writeHead = function writeHead(status, reasonOrHeaders, maybeHeaders) {
			if (!mode && !res.headersSent) {
				const headers = typeof reasonOrHeaders === 'string' ? maybeHeaders : reasonOrHeaders;
				decideFromHeaders(status, headers);
			}
			return originalWriteHead.apply(this, arguments);
		};

		res.write = function write(chunk, encodingArg, callback) {
			if (finished) return true;
			if (typeof encodingArg === 'function') { callback = encodingArg; encodingArg = undefined; }
			const chosen = decide(chunk);
			if (chosen === 'pass') { restore(); return originalWrite.call(this, chunk, encodingArg, callback); }
			if (chunk) compressor.write(toBuffer(chunk, encodingArg));
			if (typeof callback === 'function') process.nextTick(callback);
			return true;
		};

		res.end = function end(chunk, encodingArg, callback) {
			if (finished) return this;
			finished = true;
			if (typeof chunk === 'function') { callback = chunk; chunk = null; encodingArg = undefined; }
			if (typeof encodingArg === 'function') { callback = encodingArg; encodingArg = undefined; }
			const body = chunk === undefined || chunk === null ? null : toBuffer(chunk, encodingArg);
			const chosen = decide(body);
			if (chosen === 'pass') { restore(); return originalEnd.call(this, chunk, encodingArg, callback); }
			endCallback = typeof callback === 'function' ? callback : null;
			if (body) compressor.end(body);
			else compressor.end();
			return this;
		};

		next();
	};
}
