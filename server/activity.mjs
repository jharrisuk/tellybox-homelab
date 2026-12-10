import { createViewingTime } from './viewing-time.mjs';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const retention = 30 * 86400000;
const limit = 5000;

export const LIVE_SWITCH_POLL_MS = 5000;
const LIVE_SWITCH_TIMEOUT_MS = 2000;
const LIVE_SWITCH_NOTICE_MS = 20000;
const LIVE_SWITCH_ACTIVE_MS = 30000;
const CHANNEL_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function liveChannelId(session) {
	if (!session.live || !session.direct || session.relayLeaseId || session.stopping) return null;
	const id = /^dispatch-live-(.+)$/.exec(session.itemId)?.[1];
	return CHANNEL_UUID.test(id ?? '') ? id.toLowerCase() : null;
}

function liveStreamRows(data) {
	if (!Array.isArray(data?.live?.channels)) return null;
	const rows = new Map();
	for (const row of data.live.channels) {
		if (typeof row?.channel_id !== 'string' || !CHANNEL_UUID.test(row.channel_id)) continue;
		const channel = row.channel_id.toLowerCase();
		if (row.client_count === 0 || row.client_count === '0') continue;
		const stream = row.stream_id ?? row.metadata?.stream_id;
		const streamId = typeof stream === 'string' || Number.isSafeInteger(stream) ? String(stream) : '';
		// Duplicate rows cannot establish which source the channel is using.
		rows.set(channel, rows.has(channel) || !/^[1-9]\d{0,19}$/.test(streamId)
			? null : { streamId });
	}
	return rows;
}

/** Ephemeral notices for direct live sessions attached to this Dispatcharr instance. */
export function createLiveSwitchMonitor({ sessions, readStats, clock = Date.now }) {
	const states = new WeakMap();
	let busy = false;
	let nextPollAt = 0;

	async function poll() {
		const started = clock();
		if (busy || started < nextPollAt) return;
		const targets = [];
		for (const session of sessions.values()) {
			const channel = liveChannelId(session);
			if (channel && started - session.updated < LIVE_SWITCH_ACTIVE_MS) targets.push({ session, channel });
			else states.delete(session);
		}
		if (!targets.length) return;
		busy = true;
		nextPollAt = started + LIVE_SWITCH_POLL_MS;
		const signal = AbortSignal.timeout(LIVE_SWITCH_TIMEOUT_MS);
		try {
			let rows = null;
			try { rows = liveStreamRows(await readStats(signal)); } catch { /* Advisory only. */ }
			const now = clock();
			if (signal.aborted || now - started >= LIVE_SWITCH_TIMEOUT_MS) rows = null;
			for (const { session, channel } of targets) {
				if (sessions.get(session.id) !== session || liveChannelId(session) !== channel) continue;
				const previous = states.get(session);
				const row = rows?.get(channel);
				if (!row) {
					// Only a successful snapshot with a missing channel earns grace.
					// Failed, late or ambiguous observations invalidate the baseline.
					if (rows && !rows.has(channel) && previous?.channel === channel && !previous.missed
						&& now - previous.observedAt <= LIVE_SWITCH_POLL_MS + LIVE_SWITCH_TIMEOUT_MS) {
						previous.missed = true;
						continue;
					}
					states.delete(session);
					continue;
				}
				const continuous = previous?.channel === channel
					&& now - previous.observedAt <= LIVE_SWITCH_POLL_MS * (previous.missed ? 2 : 1) + LIVE_SWITCH_TIMEOUT_MS;
				const noticeUntil = continuous
					? (previous.streamId === row.streamId ? previous.noticeUntil : now + LIVE_SWITCH_NOTICE_MS)
					: 0;
				states.set(session, { ...row, channel, noticeUntil, observedAt: now });
			}
		} finally {
			busy = false;
		}
	}

	function take(session) {
		const state = states.get(session);
		if (!state || sessions.get(session.id) !== session || liveChannelId(session) !== state.channel
			|| clock() >= state.noticeUntil) return false;
		state.noticeUntil = 0;
		return true;
	}

	return { poll, take };
}

function safeText(value, max = 240) {
	if (typeof value !== 'string') return '';
	return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}
function safeNumber(value) {
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : 0;
}
// The read-only view never returns a raw user agent. It reports one coarse
// label, chosen from the validated client enum first and the agent shape only
// as a fallback.
function coarseDevice(entry) {
	const client = safeText(entry && entry.client, 32).toLowerCase();
	if (client === 'android-tv') return 'Android TV';
	if (client === 'android-phone') return 'Android app';
	const raw = safeText(entry && entry.browser, 500).toLowerCase();
	if (!raw) return 'Unknown device';
	if (/beyond\s*tv|smart-?tv|smarttv|hbbtv|tizen|web0s|webos|googletv|android ?tv|androidtv|appletv|apple ?tv|fire ?tv|firetv|crkey|bravia|roku|netcast|viera|opera ?tv|philips ?tv/.test(raw)) {
		if (/appletv|apple ?tv/.test(raw)) return 'Apple TV';
		if (/fire ?tv|firetv/.test(raw)) return 'Fire TV';
		if (/android ?tv|androidtv/.test(raw)) return 'Android TV';
		return 'Smart TV';
	}
	if (/iphone|ipod/.test(raw)) return 'iPhone';
	if (/ipad/.test(raw)) return 'iPad';
	if (/android/.test(raw)) return /mozilla|chrome|chromium|safari|firefox|edg\//.test(raw) ? 'Android browser' : 'Android app';
	if (/windows nt/.test(raw)) return 'Windows desktop';
	if (/macintosh|mac os x/.test(raw)) return 'Mac desktop';
	if (/x11|linux/.test(raw)) return 'Linux desktop';
	if (/cros/.test(raw)) return 'Desktop web';
	return 'Unknown device';
}
function safeRoute(value) {
	const route = safeText(value, 20);
	return ['local', 'relay', 'remote'].includes(route) ? route : null;
}
const LEGACY_SESSION_GAP_MS = 6 * 60 * 60 * 1000;
// Mirror the Activity client's device label (activity-summary.js deviceOf) so
// pre-deploy records group on the same connection key as the filter fallback.
function sessionDeviceLabel(entry) {
	const client = safeText(entry.client, 32).toLowerCase();
	if (client === 'android-tv') return 'Android TV';
	if (client === 'android-phone') return 'Android app';
	const raw = safeText(entry.browser || entry.userAgent, 500).toLowerCase();
	if (!raw) return 'Unknown device';
	if (/beyond\s*tv|smart-?tv|smarttv|hbbtv|tizen|web0s|webos|googletv|android ?tv|androidtv|appletv|apple ?tv|fire ?tv|firetv|crkey|bravia|roku|netcast|viera|opera ?tv|philips ?tv/.test(raw)) {
		if (/appletv|apple ?tv/.test(raw)) return 'Apple TV';
		if (/fire ?tv|firetv/.test(raw)) return 'Fire TV';
		return 'TV';
	}
	if (/iphone|ipod/.test(raw)) return 'iPhone';
	if (/ipad/.test(raw)) return 'iPad';
	if (/android/.test(raw)) return /mozilla|chrome|chromium|safari|firefox|edg\//.test(raw) ? 'Android browser' : 'Android app';
	if (/windows nt|macintosh|mac os x|x11|cros|linux/.test(raw)) return 'Desktop web';
	return 'Unknown device';
}
function legacySessionBaseKey(entry) {
	const title = safeText(entry.title, 300);
	if (!title) return '';
	const name = safeText(entry.personName, 120);
	const email = safeText(entry.email, 240);
	const identity = name ? 'person:' + name : email ? 'email:' + email
		: 'kind:' + String(entry.viewerKind || (entry.local || entry.home ? 'local' : 'unknown'));
	return identity + '|' + sessionDeviceLabel(entry) + '|' + title;
}
// Records written before d671fdc have no sessionId. Derive the same connection
// key the client fallback uses (identity | device | title) and split a group
// when consecutive records are more than six hours apart. An entry without a
// title cannot be identified reliably and keeps its own id.
function legacySessionKeys(ordered) {
	const groups = new Map();
	for (const entry of ordered) {
		if (entry.sessionId) continue;
		if (entry.type !== 'watch_started' && !(entry.type === 'playback' && entry.purpose !== 'download')) continue;
		const at = Number(entry.time);
		if (!Number.isFinite(at) || at <= 0) continue;
		const base = legacySessionBaseKey(entry);
		if (!base) continue;
		let bucket = groups.get(base);
		if (!bucket) { bucket = []; groups.set(base, bucket); }
		bucket.push(entry);
	}
	const keys = new Map();
	for (const [base, bucket] of groups) {
		bucket.sort((left, right) => Number(left.time) - Number(right.time));
		let segment = [];
		let start = 0;
		const flush = () => {
			if (!segment.length) return;
			const key = 'legacy:' + base + '|' + start;
			for (const entry of segment) keys.set(entry, key);
			segment = [];
		};
		for (const entry of bucket) {
			const at = Number(entry.time) || 0;
			if (segment.length && at - Number(segment[segment.length - 1].time) > LEGACY_SESSION_GAP_MS) flush();
			if (!segment.length) start = at;
			segment.push(entry);
		}
		flush();
	}
	return keys;
}
// Fold one connection's log records into a single row: its playback event
// carries the authoritative final state, and any watch_started snapshot is
// reduced to the moment watching actually began. Stamped records use their
// sessionId; pre-deploy records use the derived connection key so an old
// watch_started and playback(ended) do not render as two Ended rows. The
// default (ungrouped) feed is untouched.
function groupSessionRows(ordered) {
	const legacyKeys = legacySessionKeys(ordered);
	const keyOf = entry => entry.sessionId ? String(entry.sessionId)
		: legacyKeys.get(entry) || String(entry.id || ('record:' + entry.time + ':' + entry.type));
	const groups = new Map();
	const groupOf = entry => {
		const key = keyOf(entry);
		let group = groups.get(key);
		if (!group) { group = { key, playback: null, watchStarted: null }; groups.set(key, group); }
		return group;
	};
	for (const entry of ordered) {
		if (entry.type === 'watch_started') {
			const group = groupOf(entry);
			const at = Number(entry.time);
			if (!Number.isFinite(at) || at <= 0) continue;
			if (!group.watchStarted || at < Number(group.watchStarted.time)) group.watchStarted = entry;
		} else if (entry.type === 'playback' && entry.purpose !== 'download') {
			const group = groupOf(entry);
			// A later record with the same session key must not reopen a session
			// that already ended.
			if (!group.playback || (entry.state === 'ended' && group.playback.state !== 'ended')) group.playback = entry;
		}
	}
	const rows = [];
	const seen = new Set();
	for (const entry of ordered) {
		if (entry.type === 'watch_started') {
			const key = keyOf(entry);
			const group = groups.get(key);
			// The playback row already represents this connection and carries the
			// final state; the heartbeat only supplies startedAt.
			if (group?.playback || seen.has(key)) continue;
			seen.add(key);
			rows.push({ ...entry, sessionId: key, startedAt: entry.time, state: entry.state, time: entry.time, updated: entry.updated });
			continue;
		}
		if (entry.type === 'playback' && entry.purpose !== 'download') {
			const key = keyOf(entry);
			if (seen.has(key)) continue;
			seen.add(key);
			const group = groups.get(key);
			const playback = group.playback || entry;
			rows.push({ ...playback, sessionId: key, startedAt: group.watchStarted ? group.watchStarted.time : null,
				state: playback.state, time: playback.time, updated: playback.updated });
			continue;
		}
		rows.push(entry);
	}
	// Rows are emitted in the filtered order already, but a folded session uses
	// its playback time as the row time; sorting restores strict newest-first
	// when duplicate records shifted that anchor. Array.sort is stable, so equal
	// times keep the log's own reverse-insertion order.
	return rows.sort((left, right) => {
		const a = Number(left.time), b = Number(right.time);
		const validA = Number.isFinite(a) && a > 0, validB = Number.isFinite(b) && b > 0;
		if (validA && validB) return b - a;
		if (validA !== validB) return validA ? -1 : 1;
		return 0;
	});
}

export function createActivity(directory, metrics = {}) {
	const file = path.join(directory, 'activity.json');
	let events = [];
	try { events = JSON.parse(readFileSync(file, 'utf8')); }
	catch (error) { if (error.code !== 'ENOENT') throw error; }
	const active = new Map();
	const downloads = new Map();
	const viewing = createViewingTime(directory);
	const listeners = new Set();
	let timer;
	function prune() {
		events = events.filter(event => event.updated > Date.now() - retention).slice(-limit);
	}
	function save() {
		clearTimeout(timer);
		timer = null;
		prune();
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		writeFileSync(file + '.tmp', JSON.stringify(events), { mode: 0o600 });
		renameSync(file + '.tmp', file);
	}
	function record(type, identity, details = {}) {
		const event = { id: randomUUID(), type, ...identity, ...details, time: Date.now(), updated: Date.now() };
		events.push(event);
		for (const listener of listeners) { try { listener(event); } catch {} }
		save();
		return event;
	}
	function begin(id, identity, item, details = {}) {
		viewing.begin(id, identity, details.purpose);
		const title = item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.Name;
		const duration = Math.max(0, Number(item.RunTimeTicks) || Number(item.MediaSources?.[0]?.RunTimeTicks) || 0) / 1e7;
		const genres = Array.isArray(item.Genres) ? item.Genres.filter(genre => typeof genre === 'string').slice(0, 20) : [];
		active.set(id, record('playback', identity, { title, itemId: item.Id, ...(item.Type === 'Episode' && item.SeriesId ? { seriesId: item.SeriesId } : {}), duration, genres, position: 0, state: 'requested', ...details, sessionId: id }));
	}
	function beginDownload(id, identity, item, details = {}) {
		const entry = record(details.type || 'app_download', identity, { itemId: item.Id, title: item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.Name, purpose: 'download', state: 'downloading', ...details });
		downloads.set(id, { ...entry, bytes: details.offset || 0, transferredBytes: 0, totalBytes: details.totalBytes || 0 });
	}
	function downloadProgress(id, bytes) {
		const entry = downloads.get(id);
		if (entry) { entry.bytes += bytes; entry.transferredBytes += bytes; entry.updated = Date.now(); }
	}
	function endDownload(id) { downloads.delete(id); }
	function update(id, values = {}) {
		const entry = active.get(id);
		if (!entry) return;
		if (values.heartbeat) {
			viewing.update(id, { position: values.position, playing: values.state === 'playing', rate: values.rate, ended: values.state === 'ended' });
			if (values.state === 'playing' && !entry.notified && entry.purpose !== 'download') { entry.notified = true; record('watch_started', { ...entry }, { id: randomUUID(), type: 'watch_started' }); }
		}
		if (values.state === 'ended') viewing.update(id, { playing: false, ended: true });
		Object.assign(entry, values, { updated: Date.now() });
		if (values.state === 'ended') { active.delete(id); save(); }
		else if (!timer) timer = setTimeout(save, 5000).unref();
	}
	// Return only the caller's confirmed playback history. A person key spans
	// devices; a device key is used only when no person is attached; local/home
	// deliberately uses the shared home context.
	//
	// Each item keeps its own latest event, so episodes inside one series are
	// never collapsed together. A newer rewind replaces an older later position.
	// Completion requires an ended event at the known duration; a partial stop
	// is resume progress, not a finished title.
	function history(identity = {}) {
		prune();
		const personId = typeof identity.personId === 'string' ? identity.personId : '';
		const deviceId = typeof identity.deviceId === 'string' ? identity.deviceId : '';
		const shared = Boolean(identity.local || identity.home);
		const wanted = event => {
			if (event.type !== 'playback' || event.purpose === 'download' || event.shareId) return false;
			if (shared) return Boolean(event.local || event.home);
			if (personId) return event.personId === personId;
			if (deviceId) return event.deviceId === deviceId;
			return false;
		};
		const latest = new Map();
		for (const event of events) {
			if (!wanted(event) || typeof event.itemId !== 'string') continue;
			const updated = Number(event.updated) || 0;
			const previous = latest.get(event.itemId);
			if (previous && updated < previous.updated) continue;
			const position = Math.max(0, Number(event.position) || 0);
			const duration = Math.max(0, Number(event.duration) || 0);
			const completed = event.completed === true
				|| event.state === 'ended' && duration > 0 && position >= Math.max(duration * 0.95, duration - 90);
			latest.set(event.itemId, { itemId: event.itemId, seriesId: typeof event.seriesId === 'string' && event.seriesId ? event.seriesId : null,
				title: typeof event.title === 'string' ? event.title : '', position, duration, completed,
				state: typeof event.state === 'string' ? event.state : '',
				genres: Array.isArray(event.genres) ? event.genres.filter(genre => typeof genre === 'string') : [],
				updated });
		}
		return [...latest.values()].sort((a, b) => b.updated - a.updated).slice(0, 500);
	}
	const localDate = at => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

	function snapshot(options = {}) {
		prune();
		const now = Date.now();
		const current = [...active.entries()].filter(([, entry]) => entry.state !== 'requested' && entry.updated > now - 120000)
			.map(([id, entry]) => ({ ...entry, remoteMbps: metrics.transfer?.(id) || 0 }));
		const currentIds = new Set(current.map(entry => entry.id));
		// New records carry their connection key; older ones only have the event id.
		const currentSessionIds = new Set(current.map(entry => entry.sessionId || entry.id));
		const currentDownloads = [...downloads.values(), ...current.filter(entry => entry.purpose === 'download').map(entry => ({ ...entry, bytes: entry.downloadBytes || 0, totalBytes: 0, state: 'downloading' }))];
		// Stable newest-first order for the full log and the compact preview.
		// A missing/invalid time sorts last; equal times keep reverse insertion
		// order (the most recently written record first).
		const allRecent = events.map((entry, index) => ({ entry, index })).sort((left, right) => {
			const a = Number(left.entry.time), b = Number(right.entry.time);
			const validA = Number.isFinite(a) && a > 0, validB = Number.isFinite(b) && b > 0;
			if (validA && validB) return b - a || right.index - left.index;
			if (validA !== validB) return validA ? -1 : 1;
			return right.index - left.index;
		}).map(item => item.entry);
		const day = allRecent.filter(entry => entry.time > now - 86400000);
		const lastLogins = {};
		for (const event of events) {
			if (event.type !== 'login_success' || !Number.isFinite(Number(event.time))) continue;
			const at = Number(event.time);
			if (event.personId) lastLogins['person:' + event.personId] = Math.max(lastLogins['person:' + event.personId] || 0, at);
			if (event.deviceId) lastLogins['device:' + event.deviceId] = Math.max(lastLogins['device:' + event.deviceId] || 0, at);
			if (event.browserId) lastLogins['browser:' + event.browserId] = Math.max(lastLogins['browser:' + event.browserId] || 0, at);
		}
		const viewingSnapshot = viewing.snapshot();
		const users = (viewingSnapshot.users || []).map(person => {
			const daily = metrics.dailySeconds?.(person.id);
			const dailySeconds = Number.isFinite(daily) ? Math.max(0, Math.floor(daily)) : null;
			const dailyLimit = metrics.dailyLimitSeconds?.(person.id);
			return { ...person, dailySeconds, dailyMinutes: dailySeconds === null ? null : Math.floor(dailySeconds / 60),
				dailyLimitSeconds: Number.isFinite(dailyLimit) && dailyLimit > 0 ? Math.floor(dailyLimit) : null,
				dailyTimezone: dailySeconds === null ? null : (metrics.dailyTimezone || 'Europe/London'),
				dailyDay: dailySeconds === null ? null : (metrics.dailyDay?.() || localDate(now)),
				lastLogin: lastLogins[person.id] || null };
		});
		// Bounded filter facets from retained events only. This never reads a
		// separate user directory and never exposes a person who has no activity.
		const facetUsers = new Map(), facetDevices = new Map();
		for (const entry of events) {
			if (entry.personId) facetUsers.set('person:' + entry.personId, entry.personName || 'Known account');
			else if (entry.personName) facetUsers.set('person:name:' + entry.personName, entry.personName);
			if (entry.home || entry.local) facetUsers.set('local', 'Local access');
			const deviceKey = entry.deviceId ? 'device:' + entry.deviceId : entry.browserId ? 'browser:' + entry.browserId : '';
			if (deviceKey && facetDevices.size < 100) facetDevices.set(deviceKey, entry.deviceName || entry.browser || 'Unknown device');
			else if (!deviceKey && entry.browser && facetDevices.size < 100) facetDevices.set(String(entry.browser).slice(0, 160), entry.browser);
		}
		const historySince = events.reduce((lowest, entry) => Number.isFinite(Number(entry.time)) && (lowest === null || Number(entry.time) < lowest) ? Number(entry.time) : lowest, null);
		const q = String(options.q || '').trim().toLowerCase();
		const user = String(options.user || '').trim().toLowerCase();
		const device = String(options.device || '').trim().toLowerCase();
		const date = String(options.date || '').trim();
		const type = String(options.type || 'all').trim().toLowerCase();
		const textOf = entry => [entry.personName, entry.personId, entry.deviceName, entry.deviceId, entry.browserId,
			entry.browser, entry.ip, entry.mediaIp, entry.email, entry.title, entry.reason,
			entry.targetPersonName, entry.targetPersonId, entry.targetEmail, entry.targetDeviceId, entry.action, entry.preset].filter(Boolean).join(' ').toLowerCase();
		const matchesType = entry => type === 'all'
			|| type === 'remote' && !entry.local
			|| type === 'login' && String(entry.type || '').startsWith('login_')
			|| type === 'playback' && entry.type === 'playback'
			|| type === 'download' && ['browser_download', 'app_download'].includes(entry.type)
			|| type === 'account' && String(entry.type || '').startsWith('person_')
			|| type === 'security' && ['password_changed', 'sessions_revoked', 'browser_revoked', 'login_limit_reset', 'upload_limit_changed'].includes(entry.type);
		const matchesUser = entry => !user || user === 'local' && (entry.local || entry.home)
			|| (entry.personId && ('person:' + entry.personId).toLowerCase() === user)
			|| (entry.personName && ('person:name:' + entry.personName).toLowerCase() === user)
			|| (entry.targetPersonId && ('person:' + entry.targetPersonId).toLowerCase() === user)
			|| (entry.targetPersonName && ('person:name:' + entry.targetPersonName).toLowerCase() === user)
			|| String(entry.personName || '').toLowerCase() === user
			|| String(entry.targetPersonName || '').toLowerCase() === user;
		const matchesDevice = entry => !device || (entry.deviceId && ('device:' + entry.deviceId).toLowerCase() === device)
			|| (entry.browserId && ('browser:' + entry.browserId).toLowerCase() === device)
			|| (entry.targetDeviceId && ('device:' + entry.targetDeviceId).toLowerCase() === device)
			|| (entry.browserId && String(entry.browserId).toLowerCase() === device)
			|| String(entry.deviceName || '').toLowerCase() === device
			|| String(entry.browser || '').toLowerCase() === device;
		const matchesDate = entry => !date || localDate(entry.time) === date;
		const filtered = allRecent.filter(entry => matchesType(entry) && matchesUser(entry) && matchesDevice(entry)
			&& matchesDate(entry) && (!q || textOf(entry).includes(q)));
		const requestedLimit = Number(options.recentLimit);
		const requestedOffset = Number(options.recentOffset);
		const pageLimit = Number.isSafeInteger(requestedLimit) ? Math.min(200, Math.max(1, requestedLimit)) : 200;
		const offset = Number.isSafeInteger(requestedOffset) ? Math.min(5000, Math.max(0, requestedOffset)) : 0;
		// Opt-in: page connections, not raw records. Grouping happens after
		// filtering and before paging so total/offset/hasMore describe rows.
		const grouped = options.group === 'sessions';
		const rows = grouped ? groupSessionRows(filtered) : filtered;
		const recent = rows.slice(offset, offset + pageLimit).map(entry => ({ ...entry,
			state: entry.type === 'playback' && !(grouped ? currentSessionIds : currentIds).has(grouped ? entry.sessionId : entry.id) && entry.state !== 'ended' ? 'inactive' : entry.state }));
		return { viewing: { ...viewingSnapshot, users }, active: current, downloads: currentDownloads, recent,
			lastLogins,
			facets: { users: [...facetUsers.entries()].map(([id, name]) => ({ id, name })).slice(0, 100),
				devices: [...facetDevices.entries()].map(([id, name]) => ({ id, name })).slice(0, 100) },
			historySince,
			page: { limit: pageLimit, offset, total: rows.length, hasMore: offset + recent.length < rows.length,
				windowDays: 30, retentionDays: 30 },
			bandwidth: metrics.bandwidth?.(), retentionDays: 30, recordLimit: limit, stats: {
				active: current.filter(entry => entry.purpose !== 'download').length,
				downloads: currentDownloads.length,
				plays: day.filter(entry => entry.type === 'playback' && entry.purpose !== 'download').length,
				failed: day.filter(entry => ['login_failed', 'login_throttled'].includes(entry.type)).length,
				playFailed: day.filter(entry => entry.type === 'play_failed').length,
				remoteIps: new Set(day.filter(entry => !entry.local && ['login_success', 'playback'].includes(entry.type)).map(entry => entry.ip)).size
			} };
	}
	// A deliberately sanitized read model for trusted home/LAN viewers. It is
	// built from snapshot() but never carries events, addresses, account ids,
	// browser sessions, raw user agents or login state.
	function summary() {
		const current = snapshot();
		const active = current.active.filter(entry => entry && entry.purpose !== 'download').map(entry => {
			const local = Boolean(entry.local || entry.home);
			const personName = safeText(entry.personName, 120);
			const view = {
				title: safeText(entry.title, 300) || 'Unknown title',
				state: safeText(entry.state, 40),
				purpose: safeText(entry.purpose, 40) || 'watch',
				position: safeNumber(entry.position),
				duration: safeNumber(entry.duration),
				updated: safeNumber(entry.updated),
				local,
				home: Boolean(entry.home),
				// The shared renderer uses this coarse label instead of a raw agent.
				deviceLabel: coarseDevice(entry),
				// A display label, never a fabrication from an address or agent.
				personName: personName || (local ? 'Local access' : 'Unknown viewer'),
				viewerKind: personName ? 'account' : local ? 'local' : 'unknown'
			};
			const route = safeRoute(entry.mediaRoute);
			if (route) view.mediaRoute = route;
			const method = safeText(entry.method, 60);
			if (method) view.method = method;
			return view;
		});
		const bandwidth = current.bandwidth && typeof current.bandwidth === 'object' ? {
			measuredMbps: safeNumber(current.bandwidth.measuredMbps),
			mbps: safeNumber(current.bandwidth.mbps),
			activeTransfers: safeNumber(current.bandwidth.activeTransfers)
		} : null;
		return {
			generatedAt: Date.now(),
			readOnly: true,
			stats: {
				active: safeNumber(current.stats?.active),
				downloads: safeNumber(current.stats?.downloads),
				plays: safeNumber(current.stats?.plays),
				failed: safeNumber(current.stats?.failed),
				playFailed: safeNumber(current.stats?.playFailed),
				remoteIps: safeNumber(current.stats?.remoteIps)
			},
			bandwidth,
			active,
			downloadCount: Array.isArray(current.downloads) ? current.downloads.length : safeNumber(current.stats?.downloads)
		};
	}
	// Expire records on disk even when nobody opens the dashboard or starts another stream.
	setInterval(() => {
		if (events.some(entry => entry.updated <= Date.now() - retention)) save();
	}, 300000).unref();
	return { subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); }, record, begin, update, beginDownload, downloadProgress, endDownload, history, snapshot, summary, flush: save };
}
