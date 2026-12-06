import { createHash, randomUUID } from 'node:crypto';
import { createMediaToken } from './protocol.mjs';
import { createRelayLedger } from './ledger.mjs';
import { createRelayControlClient } from './control-client.mjs';
import { normalizeRelayQuality } from './quality.mjs';

const fail = (message, status = 409, code = 'RELAY_MEDIA') => Object.assign(Error(message), { status, code });
const RESOURCES = ['hls', 'segment', 'file', 'subtitle'];
const MODES = new Set(['live', 'nonstop', 'vod', 'recording', 'catchup']);
// Small, allow-listed source description returned with playback diagnostics.
const SOURCE_FIELDS = ['sourceBitrate', 'sourceCodec', 'sourceProfile', 'sourceLevel', 'sourcePixFmt',
	'sourceWidth', 'sourceHeight', 'sourceFps', 'sourceAudioCodec', 'sourceAudioChannels'];
function copyDiagnostics(lease, result) {
	lease.copyBlockers = Array.isArray(result.copyBlockers) ? result.copyBlockers.slice(0, 12) : [];
	for (const key of SOURCE_FIELDS) if (result[key] !== undefined) lease[key] = result[key];
}
function sourceFields(lease) {
	const result = {};
	for (const key of SOURCE_FIELDS) if (lease[key] !== undefined) result[key] = lease[key];
	return result;
}

/**
 * Main-side relay media authority. The worker executes; main owns accounts,
 * grants, revocation tombstone, route provenance and client heartbeat rules.
 */
export function createRelayMedia({ directory, registry, mainKeys, accountLimits, publicOrigin = '', clock = Date.now, fetcher = fetch,
	maxSessions = 3, maxGrantSeconds = 45, clientHeartbeatTimeoutMs = 30000, tombstoneMs = 90000, freshnessMs = 15000,
	maxSessionSeconds = 6 * 60 * 60 } = {}) {
	const leases = new Map();
	// A lease only enters `leases` after the worker answers. This synchronous
	// counter covers that gap so `leases.size + pendingPrepares <= maxSessions`
	// holds at every instant; otherwise concurrent starts all pass the check.
	let pendingPrepares = 0;
	// Replacement is serialized per lease: one reply can never overtake another.
	const replaceQueues = new Map();
	const egress = { bytesOutTotal: 0, sessions: new Map(), updated: 0 };
	/**
	 * The smallest remaining enabled quota, each compared with its own usage.
	 * `relayBudget` is the authoritative account-limits API; the status fallback
	 * keeps older injected test doubles and installations working.
	 */
	function budgetFor(accountKey) {
		if (accountLimits?.relayBudget) return accountLimits.relayBudget(accountKey);
		const status = accountLimits?.status?.(accountKey);
		if (!status) return { remainingSeconds: null, unlimited: true };
		const manual = status.minutes ? Math.max(0, status.minutes * 60 - Number(status.seconds || 0)) : null;
		const daily = status.dailyMinutes ? Math.max(0, status.dailyMinutes * 60 - Number(status.dailySeconds || 0)) : null;
		const values = [manual, daily].filter(value => value !== null);
		return { remainingSeconds: values.length ? Math.min(...values) : null, unlimited: values.length === 0 };
	}
	const ledger = createRelayLedger({ clock,
		chargedSeconds: accountKey => Number(accountLimits?.status?.(accountKey)?.seconds || 0),
		availableSeconds: accountKey => budgetFor(accountKey).remainingSeconds,
		chargeDifference: (accountKey, seconds) => accountLimits?.charge?.(accountKey, seconds),
		maxGrantSeconds });
	function worker() {
		const approved = registry?.approved?.();
		return approved || null;
	}
	function workerFresh(approved = worker()) {
		return Boolean(approved && approved.lastSeen && clock() - approved.lastSeen <= freshnessMs);
	}
	function enabled() { return Boolean(worker()); }
	function unavailable() {
		const approved = worker();
		if (!approved) throw fail('Relay playback is not available. Register and approve the relay worker in Installation settings. Main media was not used.', 409, 'RELAY_WORKER_UNAVAILABLE');
		if (!workerFresh(approved)) throw fail('The relay worker has not reported for 15 seconds. Relay playback is unavailable; main media was not used.', 409, 'RELAY_WORKER_STALE');
		if (leases.size + pendingPrepares >= maxSessions) throw fail('All relay playback slots are busy. Stop another stream and try again.', 429, 'RELAY_CAPACITY');
		return approved;
	}
	function accountFor(viewer, { share = false, sessionId = '' } = {}) {
		if (share) return { accountKey: 'share:' + String(sessionId || 'relay'), unlimited: true };
		const accountKey = accountLimits?.key?.(viewer) || (viewer?.local || viewer?.home ? 'local:relay' : '');
		if (!accountKey) throw fail('Relay playback needs a linked viewer account.', 403, 'RELAY_ACCOUNT');
		const remaining = budgetFor(accountKey).remainingSeconds;
		return { accountKey, unlimited: remaining === null || remaining === undefined || accountKey === 'local:relay' };
	}
	function publicPath(sessionUrl) {
		const path = String(sessionUrl || '');
		if (!path.startsWith('/relay-media/v1/s/')) throw fail('The worker returned an invalid media path.', 502, 'RELAY_WORKER_PROTOCOL');
		return path;
	}
	function playbackUrl(sessionUrl, { local = false } = {}) {
		const path = publicPath(sessionUrl);
		if (!local) return path;
		if (!publicOrigin.startsWith('https://')) throw fail('Relay playback from the local site needs the public HTTPS address. It was not silently switched to main media.', 409, 'RELAY_PUBLIC_ORIGIN');
		return new URL(path, publicOrigin).href;
	}
	function acquireGrant(lease) {
		const grants = ledger.allocate(lease.accountKey, [lease.leaseId], { now: clock() });
		const seconds = grants[lease.leaseId] || 0;
		lease.grantSeconds = seconds;
		lease.grantEndsAt = seconds ? clock() + seconds * 1000 : 0;
		lease.leaseExpiresAt = lease.grantEndsAt;
		return seconds;
	}
	function requestBody(lease, approved, extra = {}) {
		return {
			workerId: approved.workerId, leaseId: lease.leaseId, workerSessionId: lease.workerSessionId || '',
			accountKeyHash: createHash('sha256').update(lease.accountKey).digest('hex').slice(0, 32),
			itemId: lease.itemId, mode: lease.mode, modeParameters: lease.params,
			quality: lease.quality, audioIndex: lease.audioIndex, subtitleIndex: lease.subtitleIndex, position: lease.position,
			capabilities: lease.capabilities,
			externalSubtitle: lease.externalSubtitle, maxSessionSeconds: lease.maxSessionSeconds, maxBytes: lease.maxBytes,
			hardEndsAt: lease.hardEndsAt, allowedResourceClasses: RESOURCES,
			capability: lease.capability, generation: lease.generation, grantSeconds: lease.grantSeconds || 0,
			duration: lease.duration || 0, audio: lease.audio || [], subtitles: lease.subtitles || [], needsMetadata: true,
			...extra
		};
	}
	async function prepare({ session, viewer, itemId, mode, params = {}, quality, audioIndex, subtitleIndex, position = 0, textSubtitles = false,
		externalSubtitle = null, maxBytes = 0, local = false, share = false, capabilities = undefined, onRelease } = {}) {
		const approved = unavailable();
		// Reserve the slot synchronously, before any await. The capacity check in
		// unavailable() and this increment cannot interleave, so concurrent starts
		// cannot all pass the same empty check.
		pendingPrepares += 1;
		let reserved = true;
		const releaseReservation = () => { if (reserved) { reserved = false; pendingPrepares -= 1; } };
		try {
			if (!MODES.has(mode)) throw fail('Unsupported relay media mode.', 400, 'RELAY_MODE');
			const { accountKey, unlimited } = accountFor(viewer, { share, sessionId: session?.id });
			const leaseId = randomUUID(), generation = 1;
			const now = clock();
			const effectiveQuality = normalizeRelayQuality(mode, quality);
			const lease = { leaseId, sessionId: session?.id || randomUUID(), accountKey, unlimited, viewer, itemId: String(itemId), mode, params,
				quality: effectiveQuality, audioIndex, subtitleIndex, textSubtitles, externalSubtitle, maxBytes, capabilities, position: Math.max(0, Number(position) || 0),
				maxSessionSeconds: Math.max(1, Math.min(12 * 60 * 60, Number(maxSessionSeconds) || 6 * 60 * 60)),
				hardEndsAt: now + Math.max(1, Math.min(12 * 60 * 60, Number(maxSessionSeconds) || 6 * 60 * 60)) * 1000,
				generation, createdAt: now, clientHeartbeat: now, grantSeconds: 0, grantEndsAt: 0, revoked: false, tombstoneUntil: 0,
				workerSessionId: '', sessionUrl: '', capability: '', resourceState: '', onRelease, stopped: false };
			ledger.register(leaseId, accountKey, { unlimited });
			const seconds = acquireGrant(lease);
			if (!seconds) { ledger.settle(leaseId, { acknowledged: true, reason: 'no_budget' }); throw fail('This account has no allowance left for relay playback.', 429, 'RELAY_BUDGET'); }
			const control = createRelayControlClient({ worker: approved, mainKey: mainKeys.control, fetcher, clock });
			try {
				lease.capability = createMediaToken(mainKeys.media.privateKey, {
					aud: approved.workerId, leaseId, sessionId: lease.sessionId, itemId: lease.itemId, mode, generation,
					resources: RESOURCES, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + lease.maxSessionSeconds, jti: randomUUID()
				});
				const result = await control.prepare(requestBody(lease, approved), `${leaseId}:${generation}`);
				lease.workerSessionId = result.workerSessionId || '';
				lease.sessionUrl = publicPath(result.sessionUrl);
				lease.duration = Number(result.duration) || 0;
				lease.method = result.method || '';
				lease.videoCodec = result.videoCodec || '';
				lease.audioCodec = result.audioCodec || 'aac';
				lease.audio = result.audio || [];
				lease.subtitles = result.subtitles || [];
				copyDiagnostics(lease, result);
				if (Number.isInteger(result.subtitleIndex)) lease.subtitleIndex = result.subtitleIndex;
				if (Number.isFinite(Number(result.position)) && Number(result.position) >= 0) lease.position = Number(result.position);
				// Hand the slot over to the inserted lease without a gap: the
				// capacity check counts the lease from here on.
				releaseReservation();
				leases.set(leaseId, lease);
				return { ...result, url: playbackUrl(lease.sessionUrl, { local }), mediaRoute: 'relay', routeSource: 'lease', workerId: approved.workerId, leaseId, generation,
					duration: lease.duration, audio: lease.audio, subtitles: lease.subtitles, subtitleIndex: lease.subtitleIndex, position: lease.position, grantSeconds: seconds,
					method: lease.method, videoCodec: lease.videoCodec, audioCodec: lease.audioCodec, copyBlockers: lease.copyBlockers || [], ...sourceFields(lease) };
			} catch (error) {
				// The lease is registered before playbackUrl() is computed; a local
				// URL or origin refusal must not leave it in the map until the
				// heartbeat timeout.
				releaseReservation();
				leases.delete(leaseId);
				ledger.settle(leaseId, { acknowledged: true, reason: 'prepare_failed' });
				try { await control.stop({ workerId: approved.workerId, leaseId, sessionId: lease.sessionId, workerSessionId: lease.workerSessionId, reason: 'prepare_failed' }, `${leaseId}:${generation}:prepare_failed`); } catch {}
				throw error;
			}
		} finally {
			releaseReservation();
		}
	}
	async function replaceNow(leaseId, changes) {
		const lease = leases.get(leaseId);
		if (!lease || lease.stopped || lease.revoked) throw fail('This relay session has ended.', 410, 'RELAY_SESSION_ENDED');
		const approved = worker();
		if (!approved) throw fail('The relay worker is unavailable.', 503, 'RELAY_WORKER_UNAVAILABLE');
		// Everything the request and the reply may change, kept for a byte-identical
		// rollback: a failed replacement must leave the old generation intact.
		const before = { generation: lease.generation, capability: lease.capability, quality: lease.quality,
			audioIndex: lease.audioIndex, subtitleIndex: lease.subtitleIndex, externalSubtitle: lease.externalSubtitle,
			capabilities: lease.capabilities, position: lease.position, params: lease.params };
		const generation = before.generation + 1;
		lease.generation = generation;
		Object.assign(lease, { quality: changes.quality ?? lease.quality, audioIndex: changes.audioIndex ?? lease.audioIndex,
			subtitleIndex: changes.subtitleIndex ?? lease.subtitleIndex, externalSubtitle: changes.externalSubtitle ?? lease.externalSubtitle,
			capabilities: Object.hasOwn(changes, 'capabilities') ? changes.capabilities : lease.capabilities,
			position: changes.position === undefined ? lease.position : Math.max(0, Number(changes.position) || 0) });
		if (Object.hasOwn(changes, 'compatibility')) lease.params = { ...lease.params, compatibility: Boolean(changes.compatibility) };
		lease.capability = createMediaToken(mainKeys.media.privateKey, {
			aud: approved.workerId, leaseId, sessionId: lease.sessionId, itemId: lease.itemId, mode: lease.mode, generation,
			resources: RESOURCES, iat: Math.floor(clock() / 1000), exp: Math.floor(clock() / 1000) + lease.maxSessionSeconds, jti: randomUUID()
		});
		const control = createRelayControlClient({ worker: approved, mainKey: mainKeys.control, fetcher, clock });
		try {
			const result = await control.replace(requestBody(lease, approved, { previousWorkerSessionId: lease.workerSessionId }), `${leaseId}:${generation}`);
			// Only the reply for the generation that is still current may be applied.
			// A reply for a superseded generation must never overwrite a newer URL or
			// worker session.
			if (lease.generation !== generation || lease.stopped || lease.revoked) throw fail('This relay session changed while the request was in flight.', 409, 'RELAY_REPLACE_SUPERSEDED');
			lease.workerSessionId = result.workerSessionId || lease.workerSessionId;
			lease.sessionUrl = publicPath(result.sessionUrl || lease.sessionUrl);
			lease.duration = Number(result.duration) || lease.duration;
			lease.method = result.method || lease.method;
			lease.videoCodec = result.videoCodec || lease.videoCodec || '';
			lease.audioCodec = result.audioCodec || lease.audioCodec || 'aac';
			lease.audio = result.audio || lease.audio;
			lease.subtitles = result.subtitles || lease.subtitles;
			copyDiagnostics(lease, result);
			if (Number.isFinite(Number(result.quality)) && Number(result.quality) > 0) lease.quality = Number(result.quality);
			if (Number.isInteger(result.subtitleIndex)) lease.subtitleIndex = result.subtitleIndex;
			if (Number.isFinite(Number(result.position)) && Number(result.position) >= 0) lease.position = Number(result.position);
			return { ...result, url: playbackUrl(lease.sessionUrl, { local: changes.local === true }), mediaRoute: 'relay', routeSource: 'lease', workerId: approved.workerId, leaseId, generation,
				duration: lease.duration, audio: lease.audio, subtitles: lease.subtitles, subtitleIndex: lease.subtitleIndex, position: lease.position, method: lease.method,
				videoCodec: lease.videoCodec, audioCodec: lease.audioCodec, copyBlockers: lease.copyBlockers || [], ...sourceFields(lease) };
		} catch (error) {
			// Restore byte-identically. If another writer already moved the lease on,
			// its state wins and is not rolled back here.
			if (lease.generation === generation) {
				lease.generation = before.generation;
				lease.capability = before.capability;
				lease.quality = before.quality;
				lease.audioIndex = before.audioIndex;
				lease.subtitleIndex = before.subtitleIndex;
				lease.externalSubtitle = before.externalSubtitle;
				lease.capabilities = before.capabilities;
				lease.position = before.position;
				lease.params = before.params;
			}
			throw error;
		}
	}
	/** Replacements for one lease run strictly one after another, never concurrently. */
	function replace(leaseId, changes = {}) {
		const key = String(leaseId);
		const prior = replaceQueues.get(key) || Promise.resolve();
		const run = prior.then(() => replaceNow(key, changes), () => replaceNow(key, changes));
		const tail = run.then(() => {}, () => {});
		replaceQueues.set(key, tail);
		tail.then(() => { if (replaceQueues.get(key) === tail) replaceQueues.delete(key); });
		return run;
	}
	function clientHeartbeat(leaseId) {
		const lease = leases.get(leaseId);
		if (!lease || lease.revoked || lease.stopped) return false;
		lease.clientHeartbeat = clock();
		return true;
	}
	async function stop(leaseId, { acknowledged = true, reason = 'client_stop' } = {}) {
		const lease = leases.get(leaseId);
		if (!lease) return { stopped: true, already: true };
		if (lease.stopped) return { stopped: true, already: true };
		lease.stopped = true;
		const approved = worker();
		let ack = false;
		if (approved) {
			try {
				const control = createRelayControlClient({ worker: approved, mainKey: mainKeys.control, fetcher, clock });
				await control.stop({ workerId: approved.workerId, leaseId, sessionId: lease.sessionId, workerSessionId: lease.workerSessionId, reason }, `${leaseId}:${lease.generation}:stop`);
				ack = true;
			} catch { ack = false; }
		}
		// Settlement follows the observed worker acknowledgement, never the
		// caller-supplied `acknowledged` flag: a caller claiming acknowledgement
		// cannot upgrade a stop the worker did not confirm. Without confirmation
		// the worker may still hold a valid grant, so the lease becomes a
		// tombstone — exactly like an unacknowledged revoke — and keeps owning
		// its screen slot (onRelease) and relay slot until tombstoneTick()
		// expires it. lostContact charges the unreconciled grant tail once.
		const settlement = ledger.settle(leaseId, { acknowledged: ack, lostContact: !ack, reason });
		if (!ack) {
			lease.tombstoneUntil = lease.tombstoneUntil || clock() + tombstoneMs;
			return { stopped: true, acknowledged: false, tombstoneUntil: lease.tombstoneUntil, settlement };
		}
		leases.delete(leaseId);
		egress.sessions.delete(leaseId);
		try { await lease.onRelease?.(lease.sessionId, { ack: true, reason, settlement }); } catch {}
		return { stopped: true, acknowledged: true, settlement };
	}
	async function revoke(leaseId, reason = 'revoked') {
		const lease = leases.get(leaseId);
		if (!lease || lease.stopped) return { stopped: true, already: true };
		lease.revoked = true;
		lease.tombstoneUntil = lease.tombstoneUntil || clock() + tombstoneMs;
		const approved = worker();
		let ack = false;
		if (approved) {
			try {
				const control = createRelayControlClient({ worker: approved, mainKey: mainKeys.control, fetcher, clock });
				await control.stop({ workerId: approved.workerId, leaseId, sessionId: lease.sessionId, workerSessionId: lease.workerSessionId, reason: 'revoked' }, `${leaseId}:${lease.generation}:revoke`);
				ack = true;
			} catch { ack = false; }
		}
		// Lost contact: charge only the unreconciled outstanding part once.
		// The settlement echoes the observed acknowledgement, never a caller flag.
		const settlement = ledger.settle(leaseId, { acknowledged: ack, lostContact: !ack, reason });
		egress.sessions.delete(leaseId);
		lease.stopped = true;
		if (ack) {
			leases.delete(leaseId);
			try { await lease.onRelease?.(lease.sessionId, { ack: true, reason, settlement }); } catch {}
		}
		return { revoked: true, acknowledged: ack, tombstoneUntil: lease.tombstoneUntil, settlement };
	}
	function tombstoneTick() {
		for (const lease of leases.values()) {
			if (!lease.stopped || !lease.tombstoneUntil) continue;
			if (clock() >= lease.tombstoneUntil) {
				leases.delete(lease.leaseId);
				egress.sessions.delete(lease.leaseId);
				try { lease.onRelease?.(lease.sessionId, { ack: false, reason: 'tombstone_expired' }); } catch {}
			}
		}
	}
	function tick() {
		tombstoneTick();
		for (const lease of [...leases.values()]) {
			if (lease.stopped || lease.revoked) continue;
			if (clock() - lease.clientHeartbeat > clientHeartbeatTimeoutMs) { void revoke(lease.leaseId, 'client_heartbeat_timeout'); continue; }
			const remaining = lease.grantEndsAt - clock();
			if (remaining <= Math.min(10000, maxGrantSeconds * 1000 / 2)) acquireGrant(lease);
			if (!lease.grantEndsAt || clock() >= lease.grantEndsAt && lease.grantSeconds === 0) { void revoke(lease.leaseId, 'budget_exhausted'); }
		}
	}
	const pending = new Set();
	function track(promise) { pending.add(promise); promise.finally(() => pending.delete(promise)); return promise; }
	function workerHeartbeat({ workerId, body = {} } = {}) {
		const approved = worker();
		if (!approved || approved.workerId !== workerId) throw fail('Relay worker is not approved.', 403, 'RELAY_WORKER_IDENTITY');
		const reported = body.health && typeof body.health === 'object' ? body.health : {};
		const health = { capacity: body.capacity, resources: body.resources, version: body.version, at: clock() };
		// Only an explicit signed boolean may change self-test health. Strings,
		// missing fields and other truthy values are ignored.
		if (reported.upstream === true || reported.upstream === false) health.upstream = reported.upstream;
		registry.touch(workerId, { bytesOutTotal: Number(body.bytesOutTotal) || 0, health });
		egress.bytesOutTotal = Number(body.bytesOutTotal) || egress.bytesOutTotal;
		egress.updated = clock();
		const instructions = [];
		for (const item of Array.isArray(body.leases) ? body.leases.slice(0, maxSessions) : []) {
			const lease = leases.get(item.leaseId);
			if (!lease || lease.stopped || lease.revoked) { instructions.push({ leaseId: item.leaseId, action: 'stop' }); continue; }
			lease.lastWorkerSeq = Number(item.seq) || lease.lastWorkerSeq || 0;
			lease.bytesOutTotal = Number(item.bytesOutTotal) || 0;
			// The worker's player state (for example a live 'reconnecting' gap) is
			// stored for the lease view; it never changes grant or revocation rules.
			lease.resourceState = typeof item.resourceState === 'string' ? item.resourceState.slice(0, 32) : lease.resourceState || '';
			egress.sessions.set(lease.leaseId, lease.bytesOutTotal);
			if (clock() - lease.clientHeartbeat > clientHeartbeatTimeoutMs) {
				instructions.push({ leaseId: lease.leaseId, action: 'stop', reason: 'client_heartbeat_timeout' });
				void revoke(lease.leaseId, 'client_heartbeat_timeout');
				continue;
			}
			if (lease.grantEndsAt - clock() < 15000) acquireGrant(lease);
			if (!lease.grantSeconds) { instructions.push({ leaseId: lease.leaseId, action: 'stop', reason: 'budget_exhausted' }); void revoke(lease.leaseId, 'budget_exhausted'); continue; }
			instructions.push({ leaseId: lease.leaseId, action: 'renew', grantSeconds: lease.grantSeconds, remainingSeconds: Math.max(0, Math.ceil((lease.grantEndsAt - clock()) / 1000)), hardEndsAt: lease.hardEndsAt });
		}
		return { serverTime: clock(), instructions, maxSessionSeconds };
	}
	function status() {
		const approved = worker();
		return { enabled: enabled(), worker: approved ? { workerId: approved.workerId, fingerprint: approved.fingerprint, lastSeen: approved.lastSeen, fresh: workerFresh(approved) } : null,
			sessions: [...leases.values()].filter(lease => !lease.stopped).length, egress: { bytesOutTotal: egress.bytesOutTotal, updated: egress.updated },
			leases: [...leases.values()].filter(lease => !lease.stopped).map(lease => ({ leaseId: lease.leaseId, sessionId: lease.sessionId, mode: lease.mode, resourceState: lease.resourceState || '' })),
			resourceClasses: RESOURCES, maxSessions, maxGrantSeconds };
	}
	return { prepare, replace, stop, revoke, clientHeartbeat, tick, workerHeartbeat, status, enabled, playbackUrl, ledger, leases, egress,
		_track: track, _settled: () => Promise.allSettled([...pending]) };
}
