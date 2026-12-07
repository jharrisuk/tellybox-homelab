import { randomBytes } from 'node:crypto';
import { controlHeaders, signControl } from './protocol.mjs';

const fail = (message, status = 502, code = 'RELAY_CONTROL', extra = {}) => Object.assign(Error(message), { status, code }, extra);
const ROUTES = { prepare: '/internal/worker/prepare', activate: '/internal/worker/activate', replace: '/internal/worker/replace', stop: '/internal/worker/stop' };

// Worker answers are untrusted. Classify them by the worker's own bounded
// machine code and the request mode, then answer the client with one fixed,
// credential-free sentence. The worker's error text, URLs, headers and body
// never cross this boundary. The redacted category and bounded code stay on the
// error for operators and the play activity record.
const LIVE_MODES = new Set(['live', 'nonstop', 'catchup']);
const CLIENT_SAFE = {
	capacity: { status: 429, code: 'RELAY_WORKER_CAPACITY', message: 'All relay playback slots are busy. Stop another stream and try again.' },
	compatibility: { status: 409, code: 'VOD_COMPATIBILITY_REQUIRED', message: 'This title needs compatibility playback.' },
	auth: { status: 503, code: 'RELAY_WORKER_AUTH', message: 'The relay worker refused this playback request.' },
	unavailable: { status: 503, code: 'RELAY_WORKER_UNAVAILABLE', message: 'The relay worker is not ready for playback. Relay playback is unavailable; main media was not used.' },
	channel: { status: 503, code: 'RELAY_WORKER_CHANNEL', message: 'The relay worker could not open this channel. Please try another channel.' },
	source: { status: 503, code: 'RELAY_WORKER_SOURCE', message: 'The relay worker could not prepare this title. Please try again.' },
	session: { status: 410, code: 'RELAY_WORKER_SESSION', message: 'This relay session is no longer available. Please press play again.' },
	refused: { status: 503, code: 'RELAY_WORKER_REFUSED', message: 'The relay worker refused this playback request.' }
};
const CLIENT_SAFE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const OPERATOR_CODE = /^[A-Z0-9_]{1,64}$/;
function refusalCategory(status, workerCode, mode) {
	if (status === 429 || workerCode === 'RELAY_CAPACITY' || workerCode === 'RELAY_BUDGET') return 'capacity';
	if (workerCode === 'VOD_COMPATIBILITY_REQUIRED') return 'compatibility';
	if (status === 401 || status === 403 || /^RELAY_(?:WORKER_AUTH|MEDIA_TOKEN|MEDIA_EXPIRED|MEDIA_SCOPE)$/.test(workerCode)) return 'auth';
	if (/^VOD_(?:ENCODER|PRODUCER)_/.test(workerCode)) return 'source';
	// RELAY_UPSTREAM covers "the worker cannot reach Dispatcharr" as well as a
	// channel that would not open, so it is infrastructure, never a channel fault.
	if (/^RELAY_(?:PLAYER|PREPARE|CHANNEL_OPEN)$/.test(workerCode)) return LIVE_MODES.has(mode) ? 'channel' : 'source';
	if (/^RELAY_(?:CONTROL_STALE|CONTROL_LOST|WORKER_IDENTITY|WORKER_PROTOCOL|WORKER_UNAVAILABLE|WORKER_STALE)$/.test(workerCode)) return 'unavailable';
	if (status === 404 || status === 409 || status === 410) return 'session';
	if (status === 503) return 'unavailable';
	return 'refused';
}
function workerRefusal(status, workerCode, mode) {
	const numeric = Number(status) || 0;
	const category = refusalCategory(numeric, workerCode, mode);
	const mapped = CLIENT_SAFE[category];
	// Keep a client status only where it already carries meaning for the app.
	const kept = [404, 409, 410, 429].includes(numeric) ? numeric : mapped.status;
	// Keep the worker's machine code when it is a plain bounded token: a few
	// clients switch on it (compatibility, failover). Never echo anything else.
	const code = CLIENT_SAFE_CODE.test(workerCode) ? workerCode : mapped.code;
	return fail(mapped.message, kept, code, {
		workerCategory: category,
		workerCode: OPERATOR_CODE.test(workerCode) ? workerCode : 'UNKNOWN'
	});
}

export function createRelayControlClient({ worker, mainKey, fetcher = fetch, clock = Date.now, timeoutMs = 8000 } = {}) {
	if (!worker?.controlUrl) throw fail('No approved relay worker is configured.', 409, 'RELAY_WORKER_UNAVAILABLE', { workerCategory: 'unavailable', workerCode: 'UNCONFIGURED' });
	const base = new URL(worker.controlUrl);
	async function call(action, body, { idempotencyKey = '' } = {}) {
		const route = ROUTES[action];
		if (!route) throw fail('Unknown worker action.', 400);
		const path = route;
		const timestamp = String(clock());
		const nonce = randomBytes(18).toString('base64url');
		const headers = { 'content-type': 'application/json', ...controlHeaders(mainKey.privateKey, { method: 'POST', path, body, now: clock(), nonce }) };
		if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
		let response;
		try {
			response = await fetcher(new URL(path, base), { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
				signal: AbortSignal.timeout(action === 'prepare' || action === 'replace' ? 20000 : timeoutMs) });
		} catch (error) {
			const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
			throw fail(timedOut ? 'The relay worker did not answer in time.' : 'The relay worker is unreachable. Relay playback is unavailable; main media was not used.', 503, 'RELAY_WORKER_UNREACHABLE',
				{ workerCategory: 'unavailable', workerCode: timedOut ? 'TIMEOUT' : 'UNREACHABLE' });
		}
		const text = await response.text();
		let data = {};
		try { data = text ? JSON.parse(text) : {}; } catch {
			throw fail('The relay worker returned an invalid response.', 502, 'RELAY_WORKER_PROTOCOL', { workerCategory: 'unavailable', workerCode: 'INVALID_JSON' });
		}
		if (!response.ok) {
			const workerCode = String(data?.code || '').trim().toUpperCase().slice(0, 64);
			throw workerRefusal(response.status, workerCode, body?.mode);
		}
		if (data.workerId && worker.workerId && data.workerId !== worker.workerId) throw fail('The relay worker identity did not match the approved worker.', 502, 'RELAY_WORKER_IDENTITY', { workerCategory: 'unavailable', workerCode: 'IDENTITY' });
		return data;
	}
	return {
		prepare: (body, idempotencyKey) => call('prepare', body, { idempotencyKey }),
		activate: (body, idempotencyKey) => call('activate', body, { idempotencyKey }),
		replace: (body, idempotencyKey) => call('replace', body, { idempotencyKey }),
		stop: (body, idempotencyKey) => call('stop', body, { idempotencyKey }),
		verifyControl: request => signControl(mainKey.privateKey, request)
	};
}
