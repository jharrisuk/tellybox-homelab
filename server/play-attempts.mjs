import { createHash } from 'node:crypto';

const uuid = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const ttl = 120_000;
const maxAttempts = 512;
const maxOwnerAttempts = 64;
const maxWaiters = 4;
const maxPending = 16;
const maxOwnerPending = 4;
const admissionBytes = 8 * 1024 * 1024;

const expired = { status: 409, json: { code: 'PLAY_ATTEMPT_EXPIRED', error: 'Start playback again.' } };

export function createPlayAttempts({ prepare, sessionFor, checkReplay }) {
	const attempts = new Map();
	let pending = 0;
	let retainedBytes = 0;

	function sendCurrent(req, res, outcome, owner) {
		if (res.destroyed) return;
		const active = outcome.sessionId && sessionFor(outcome.sessionId);
		const current = active && active.session.owner === owner && active.revision === outcome.revision && active.generation === outcome.generation;
		checkReplay(req, current ? active.session : undefined);
		if (outcome.sessionId && !current) return send(res, expired);
		return send(res, outcome);
	}

	return async function play(req, res) {
		const id = req.body?.playAttemptId;
		const owner = req.jserverApp?.owner;
		if (id === undefined || !owner || owner !== req.jserverOwner) return prepare(req, res);
		if (typeof id !== 'string' || !uuid.test(id)) return res.status(400).json({ error: 'Invalid playback attempt ID.' });

		const now = Date.now();
		let ownerAttempts = 0;
		let ownerPending = 0;
		for (const [key, entry] of attempts) {
			if (entry.expires <= now) {
				attempts.delete(key);
				retainedBytes -= entry.bytes;
			} else if (entry.owner === owner) {
				ownerAttempts++;
				if (entry.pending) ownerPending++;
			}
		}
		const key = `${owner}:${id.toLowerCase()}`;
		const viewer = req.jserverViewer;
		const fingerprint = createHash('sha256').update(JSON.stringify([req.jserverApp.role, viewer.personId, req.body])).digest('hex');
		const existing = attempts.get(key);
		if (existing) {
			if (existing.fingerprint !== fingerprint) return res.status(409).json({ code: 'PLAY_ATTEMPT_MISMATCH', error: 'This playback attempt has different parameters.' });
			if (existing.waiters >= maxWaiters) return res.sendStatus(429);
			existing.waiters++;
			try {
				if (existing.pending) await existing.pending;
				return sendCurrent(req, res, existing.outcome, owner);
			} finally {
				existing.waiters--;
			}
		}
		if (attempts.size >= maxAttempts || ownerAttempts >= maxOwnerAttempts ||
			pending >= maxPending || ownerPending >= maxOwnerPending || retainedBytes >= admissionBytes) return res.sendStatus(429);

		const entry = { owner, fingerprint, waiters: 0, expires: Infinity };
		attempts.set(key, entry);
		pending++;
		let outcome;
		// The authenticated attempt owns preparation, so dropping its first socket
		// cannot abort a session another transport is waiting for.
		const reply = {
			destroyed: false,
			writableEnded: false,
			statusCode: 200,
			status(value) { this.statusCode = value; return this; },
			json(json) {
				this.writableEnded = true;
				const sessionId = this.statusCode < 400 ? json?.session : undefined;
				const active = sessionId && sessionFor(sessionId);
				outcome = { status: this.statusCode, body: JSON.stringify(json), sessionId, revision: active?.revision, generation: active?.generation };
			},
			sendStatus(status) {
				this.writableEnded = true;
				this.statusCode = status;
				outcome = { status };
			}
		};
		entry.pending = (async () => {
			try {
				await prepare(req, reply);
			} catch (error) {
				outcome = { error: {
					name: error.name, status: error.status, message: error.message, code: error.code,
					retry: error.retry, retryAfter: error.retryAfter, device: error.device
				} };
			}
			outcome ??= expired;
			// Never discard a response after admission. A large result can close
			// admission to new attempts, while existing attempts remain replayable.
			entry.bytes = 128 + 2 * (outcome.body?.length || outcome.error?.message?.length || 0);
			retainedBytes += entry.bytes;
			entry.outcome = outcome;
			entry.expires = Date.now() + ttl;
			entry.pending = null;
			pending--;
		})();
		await entry.pending;
		if (outcome.sessionId) return sendCurrent(req, res, outcome, owner);
		if (!res.destroyed) return send(res, outcome);
	};
}

function send(res, outcome) {
	if (outcome.error) throw Object.assign(new Error(outcome.error.message), outcome.error);
	if (outcome.body !== undefined) return res.status(outcome.status).json(JSON.parse(outcome.body));
	if (outcome.json !== undefined) return res.status(outcome.status).json(outcome.json);
	return res.sendStatus(outcome.status);
}
