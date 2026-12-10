// Typed tools for the Tellybox assistant.
//
// Every tool runs in the Tellybox process and uses a credential Tellybox
// already holds. The agent gets bounded JSON, never a key, URL with a token, or
// database connection string. Missing configuration is `{configured:false}`.
//
// The family agent gets read-only tools only. Five admin-only write tools use an
// explicit preview/confirm handshake: the first call returns a one-use token and
// never performs a write; the second call consumes that token and performs
// exactly one action. There is no retry, import, refresh or raw SQL tool.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scrubText } from './agent-gateway.mjs';
import { createArr } from './agent-arr.mjs';
import { createDispatcharr } from './agent-dispatcharr.mjs';

const SERVICES = ['tellybox', 'jellyfin', 'dispatcharr', 'qbittorrent', 'sonarr', 'radarr', 'prowlarr', 'bazarr'];
const ARR_APPS = ['sonarr', 'radarr', 'prowlarr', 'bazarr'];
const STATUS_REPORT_UNCONFIGURED = 'The status report endpoint is not configured.';
const STATUS_REPORT_UNAVAILABLE = 'The status report is unavailable right now.';

// The configured value is a base address, but accept the text endpoint too so
// either spelling of the host address works. Only http(s) is a valid report
// endpoint; anything else is treated as not configured.
function statusReportEndpoint(value) {
	const text = typeof value === 'string' ? value.trim() : '';
	if (!text) return null;
	let url;
	try { url = new URL(text); } catch { return null; }
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
	url.search = '';
	url.hash = '';
	url.username = '';
	url.password = '';
	url.pathname = /\/status(?:\.json)?\/?$/.test(url.pathname)
		? url.pathname.replace(/\/status(?:\.json)?\/?$/, '/status.json')
		: url.pathname.replace(/\/?$/, '/status.json');
	return url;
}

// Read the bearer token at call time: a fresh installation starts without the
// file and must stay disabled until the owner installs it.
function statusReportToken(file) {
	if (!file) return '';
	try {
		const token = readFileSync(file, 'utf8').trim();
		return token && token.length <= 512 ? token : '';
	} catch { return ''; }
}

function string(value, max = 200) {
	return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function integer(value, fallback, min, max) {
	const number = Number(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(number)));
}

// The guide's own placeholder rule: a TBA block carries no real programme
// identity. Pass it through, labelled, rather than inventing a title. Kept in
// step with dispatcharr-guide.mjs.
const isPlaceholderTitle = value => /^\s*(?:to\s+be\s+announced|t\.?\s*b\.?\s*a\.?)[\s.!?…]*$/i.test(String(value ?? ''));

// qBittorrent's own one-use confirmation token lives for 60 seconds. Keep the
// Tellybox token within that same window so the advertised expiry is honest.
const WRITE_CONFIRM_TTL_MS = 60 * 1000;
const WRITE_CONFIRM_LIMIT = 100;
const MAX_TMDB_ID = 2_147_483_647;
const CONFIRM_EXPIRED = 'That confirmation has expired or was already used. Start again.';
const CONFIRM_MISMATCH = 'That confirmation is for a different action or item. Start again.';

function positiveId(value) {
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) && value > 0 && value <= MAX_TMDB_ID ? value : null;
	}
	if (typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value)) {
		const number = Number(value);
		return Number.isSafeInteger(number) && number > 0 && number <= MAX_TMDB_ID ? number : null;
	}
	return null;
}

// Strict: every entry must be a positive integer (or its canonical digit
// string). Deduplicate, sort, then cap the advertised limit at 100 seasons.
function seasonList(value) {
	if (!Array.isArray(value) || value.length === 0) return null;
	const numbers = [];
	for (const entry of value) {
		const number = typeof entry === 'number'
			? entry
			: typeof entry === 'string' && /^[1-9]\d*$/.test(entry) ? Number(entry) : null;
		if (!Number.isSafeInteger(number) || number < 1) return null;
		numbers.push(number);
	}
	return [...new Set(numbers)].sort((left, right) => left - right).slice(0, 100);
}

function sameSeasons(left, right) {
	return Array.isArray(left) && Array.isArray(right)
		&& left.length === right.length
		&& left.every((value, index) => value === right[index]);
}

function pick(object, keys) {
	const result = {};
	if (!object || typeof object !== 'object') return result;
	for (const key of keys) if (object[key] !== undefined && object[key] !== null) result[key] = object[key];
	return result;
}

function readable(value, limit = 48_000) {
	const text = JSON.stringify(value);
	if (text.length <= limit) return value;
	return { ok: false, error: 'The result is too large. Narrow the query or lower the row limit.' };
}

async function readJson(file) {
	try { return JSON.parse(readFileSync(file, 'utf8')); }
	catch { return null; }
}

function readJsonSync(file) {
	try { return JSON.parse(readFileSync(file, 'utf8')); }
	catch { return {}; }
}

async function diskRoot(root) {
	if (!root) return null;
	try {
		const info = await statfs(root);
		const total = Number(info.blocks) * Number(info.bsize);
		const free = Number(info.bavail) * Number(info.bsize);
		return { path: root, total, free };
	} catch {
		return null;
	}
}

async function largest(root, cap = 2_000) {
	if (!root) return [];
	let seen = 0;
	const found = [];
	async function walk(directory, depth) {
		if (depth < 0 || seen >= cap) return;
		let entries;
		try { entries = await readdir(directory, { withFileTypes: true }); }
		catch { return; }
		for (const entry of entries) {
			if (seen++ >= cap) return;
			const target = path.join(directory, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) await walk(target, depth - 1);
			else if (entry.isFile()) {
				try {
					const info = await stat(target);
					found.push({ path: target, size: info.size });
				} catch { /* skip */ }
			}
		}
	}
	await walk(root, 1);
	return found.sort((left, right) => right.size - left.size).slice(0, 5);
}

export function createAgentTools({
	version = '',
	authDirectory,
	jelly,
	seerr,
	seerrConfigured = false,
	seerrFile = '',
	seerrFetcher = fetch,
	qbittorrent,
	dispatcharr,
	recordings,
	guide,
	activity,
	uploadLimit,
	relayStatus,
	dispatcharrFile = path.join(authDirectory || '.', 'dispatcharr.json'),
	peopleFile = path.join(authDirectory || '.', 'people.json'),
	arrFile = path.join(authDirectory || '.', 'arr.json'),
	insightsFile = '',
	statusReportUrl = '',
	statusReportTokenFile = '',
	statusFetcher = fetch,
	mediaRoot = '/media',
	downloadRoot = '',
	backupRoot = '',
	logFiles = {},
	arrFetcher = fetch,
	audit = () => {},
	clock = () => Date.now()
} = {}) {
	const tools = new Map();
	// One random session identity per tools instance, held for the whole
	// process. qBittorrent binds its own one-use token to it. The value never
	// leaves this module.
	const qbitSessionToken = randomBytes(32).toString('hex');
	// Tellybox's own one-use tokens. A token is keyed to the user's explicit
	// confirmation and stores only the upstream token plus the reviewed action.
	const pendingWrites = new Map();
	function pruneWrites(now) {
		for (const [token, entry] of pendingWrites) if (now >= entry.expiresAt) pendingWrites.delete(token);
		while (pendingWrites.size >= WRITE_CONFIRM_LIMIT) pendingWrites.delete(pendingWrites.keys().next().value);
	}
	function newWriteToken() {
		return randomBytes(32).toString('hex');
	}
	function takeWriteToken(token, kind, now) {
		const clean = typeof token === 'string' ? token.trim().toLowerCase() : '';
		if (!/^[a-f0-9]{64}$/.test(clean)) return null;
		const entry = pendingWrites.get(clean);
		if (!entry || entry.kind !== kind) return null;
		if (now >= entry.expiresAt) {
			pendingWrites.delete(clean);
			return null;
		}
		return { token: clean, entry };
	}
	// The existing installation already holds Sonarr/Radarr in data/insights.json.
	// auth-data/arr.json is an optional override and the only place for the
	// optional Prowlarr/Bazarr keys. No new credential file is required.
	function arrConfigSync() {
		const base = insightsFile ? readJsonSync(insightsFile) : {};
		const override = readJsonSync(arrFile);
		return { ...(base && typeof base === 'object' ? base : {}), ...(override && typeof override === 'object' ? override : {}) };
	}
	const arr = createArr({ config: () => arrConfigSync(), fetcher: arrFetcher });
	const dispatch = createDispatcharr({
		config: () => readJsonSync(dispatcharrFile),
		query: route => {
			if (!dispatcharr?.read) throw new Error('Dispatcharr reads are not available.');
			return dispatcharr.read(route);
		}
	});

	function dispatchView(result) {
		if (result && result.configured === true && result.available === false) {
			return { configured: false, reason: result.reason || 'Dispatcharr is not connected.' };
		}
		return result;
	}

	function define(name, description, inputSchema, handler) {
		tools.set(name, { name, description, inputSchema, handler });
	}

	async function safe(name, handler) {
		try {
			return readable(await handler());
		} catch (error) {
			if (error?.configured === false) return { configured: false };
			// Never return a raw upstream body, URL or credential.
			return { ok: false, configured: true, error: scrubText(String(error?.message || 'The read failed.').slice(0, 240)) };
		}
	}

	async function jellyUp() {
		try { await jelly('/System/Info'); return true; }
		catch { return false; }
	}

	async function seerrUp() {
		const config = seerrFile ? await readJson(seerrFile) : null;
		if (!config || typeof config.url !== 'string' || typeof config.key !== 'string') return false;
		try {
			const response = await seerrFetcher(new URL('/api/v1/status', config.url), {
				headers: { 'X-Api-Key': config.key, Accept: 'application/json' },
				signal: AbortSignal.timeout(8_000), redirect: 'error'
			});
			try { await response.body?.cancel(); } catch { /* ignore */ }
			return response.ok;
		} catch { return false; }
	}

	const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(5_000, Number(ms) || 0))));
	const secondsOf = ticks => {
		const value = Number(ticks);
		return Number.isFinite(value) && value >= 0 ? Math.round(value / 1e7) : null;
	};
	const mbpsOf = bps => {
		const value = Number(bps);
		return Number.isFinite(value) && value > 0 ? Math.round(value / 1e5) / 10 : null;
	};
	const textOf = (value, max = 300) => typeof value === 'string' ? value.trim().slice(0, max) : '';
	// Guide rows carry ISO times; normalize them and keep the absence honest.
	const guideTime = value => {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
	};
	const guideProgramme = programme => {
		const title = textOf(programme?.Name, 300);
		if (!title) return null;
		return {
			title,
			start: guideTime(programme?.StartDate),
			end: guideTime(programme?.EndDate),
			...(isPlaceholderTitle(title) ? { placeholder: true } : {})
		};
	};
	// Report lines are summary text, but scrub them anyway so a URL, chat
	// link, credential or absolute path can never reach the assistant through
	// an upstream field.
	function statusReportText(value, max) {
		let text = textOf(value, max);
		text = scrubText(text);
		text = text.replace(/\bhttps?:\/\/\S+/gi, '[link]');
		text = text.replace(/(^|[\s("'])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g, '$1[path]');
		return text;
	}
	function statusReportItems(value) {
		if (!Array.isArray(value)) return [];
		return value
			.filter(item => item && typeof item === 'object' && !Array.isArray(item))
			.slice(0, 200)
			.map(item => ({
				key: textOf(item.key, 80),
				label: statusReportText(item.label, 200),
				level: textOf(item.level, 20),
				line: statusReportText(item.line, 500)
			}));
	}
	function titleOf(item) {
		return textOf(item?.CurrentProgram?.Name) || textOf(item?.Name) || textOf(item?.ChannelName) || 'Unknown title';
	}
	function streamOf(item, type) {
		const streams = Array.isArray(item?.MediaStreams) ? item.MediaStreams : [];
		return streams.find(stream => String(stream?.Type || '').toLowerCase() === type) || null;
	}
	function videoLabel(item, transcode) {
		const video = streamOf(item, 'video');
		const codec = textOf(video?.Codec, 30).toUpperCase();
		const depth = Number(video?.BitDepth) > 8 ? `${Number(video.BitDepth)}-bit ` : '';
		const height = Number(video?.Height) > 0 ? `${Math.round(Number(video.Height))}p` : '';
		const source = [codec, depth + height].filter(Boolean).join(' ').trim();
		if (!transcode) return source || null;
		const target = textOf(transcode?.VideoCodec, 30).toUpperCase() || 'a compatible format';
		return source ? `${source} -> ${target}` : `Transcode to ${target}`;
	}
	function audioLabel(item, transcode) {
		const audio = streamOf(item, 'audio');
		const codec = textOf(audio?.Codec, 30).toUpperCase();
		const channels = textOf(audio?.ChannelLayout, 40) || (Number(audio?.Channels) > 0 ? `${Number(audio.Channels)}ch` : '');
		const source = [codec, channels].filter(Boolean).join(' ').trim();
		if (!transcode) return source || null;
		const target = textOf(transcode?.AudioCodec, 30).toUpperCase() || 'stereo';
		return source ? `${source} -> ${target}` : `Transcode to ${target}`;
	}
	// Reasons come first; only when Jellyfin or activity has none do we derive
	// one from visible evidence. Never invent one: 'not reported' is honest.
	function transcodeReasonFor({ transcoding, reasons, sourceMbps, streamMbps, audioMismatch, videoMismatch, subtitlesBurned }) {
		if (!transcoding) return '';
		const joined = Array.isArray(reasons)
			? reasons.map(reason => textOf(reason, 60)).filter(Boolean).slice(0, 8).join(', ')
			: textOf(reasons, 160);
		if (joined) return joined;
		if (Number.isFinite(streamMbps) && Number.isFinite(sourceMbps) && streamMbps > 0 && sourceMbps > 0 && streamMbps < sourceMbps) {
			return 'quality ceiling';
		}
		if (audioMismatch) return 'audio codec mismatch';
		if (videoMismatch) return 'video codec mismatch';
		if (subtitlesBurned) return 'subtitles included in the picture';
		return 'not reported';
	}
	function codecMismatch(sourceCodec, targetCodec) {
		const source = textOf(sourceCodec, 30).toLowerCase();
		const target = textOf(targetCodec, 30).toLowerCase();
		return Boolean(source && target && source !== target);
	}
	function sessionRow(session, activityEntry, positionOverride) {
		const item = session?.NowPlayingItem || {};
		const play = session?.PlayState || {};
		const transcode = session?.TranscodingInfo || null;
		const transcodeReasons = Array.isArray(transcode?.TranscodeReasons)
			? transcode.TranscodeReasons.map(reason => textOf(reason, 60)).filter(Boolean).slice(0, 8)
			: [];
		const playMethod = transcode || play.PlayMethod === 'Transcode' ? 'Transcode' : (textOf(play.PlayMethod, 40) || 'DirectPlay');
		const transcoding = playMethod === 'Transcode';
		const sourceBitrateMbps = mbpsOf(item?.MediaSources?.[0]?.Bitrate ?? item?.Bitrate);
		const streamBitrateMbps = transcode ? (mbpsOf(transcode?.Bitrate) ?? sourceBitrateMbps) : sourceBitrateMbps;
		const sourceVideo = streamOf(item, 'video');
		const sourceAudio = streamOf(item, 'audio');
		const subtitleIndex = Number(play.SubtitleStreamIndex);
		const subtitlesBurned = Number.isInteger(subtitleIndex) && subtitleIndex >= 0
			&& (Array.isArray(item?.MediaStreams) ? item.MediaStreams : [])
				.some(stream => Number(stream?.Index) === subtitleIndex && String(stream?.Type || '').toLowerCase() === 'subtitle' && stream?.IsExternal !== true);
		const transcodeReason = transcodeReasonFor({
			transcoding,
			reasons: transcodeReasons,
			sourceMbps: sourceBitrateMbps,
			streamMbps: streamBitrateMbps,
			audioMismatch: codecMismatch(sourceAudio?.Codec, transcode?.AudioCodec),
			videoMismatch: codecMismatch(sourceVideo?.Codec, transcode?.VideoCodec),
			subtitlesBurned
		});
		const route = textOf(activityEntry?.mediaRoute, 20).toLowerCase()
			|| (session?.IsLocal === true ? 'local' : 'remote');
		const positionSeconds = positionOverride ?? secondsOf(play.PositionTicks);
		const updated = Number(activityEntry?.updated);
		const lastActivity = Date.parse(session?.LastActivityDate || '');
		const lastUpdateAgeSeconds = Number.isFinite(updated) && updated > 0
			? Math.max(0, Math.round((Date.now() - updated) / 1000))
			: Number.isFinite(lastActivity) ? Math.max(0, Math.round((Date.now() - lastActivity) / 1000)) : null;
		return {
			who: textOf(session?.UserName) || textOf(activityEntry?.personName) || 'Unknown viewer',
			device: textOf(session?.DeviceName) || textOf(activityEntry?.deviceName) || 'Unknown device',
			client: textOf(session?.Client, 80) || textOf(activityEntry?.method, 80) || '',
			route,
			title: titleOf(item),
			series: textOf(item?.SeriesName) || '',
			state: play.IsPaused === true ? 'paused' : play.IsPlaying === false ? 'idle' : 'playing',
			positionSeconds,
			positionDeltaSeconds: null,
			stalled: false,
			lastUpdateAgeSeconds,
			playMethod,
			transcoding,
			transcodeReason,
			sourceBitrateMbps,
			streamBitrateMbps,
			video: videoLabel(item, transcode),
			audio: audioLabel(item, transcode),
			transcodeReasons,
			source: 'jellyfin'
		};
	}
	function activityRow(entry) {
		const updated = Number(entry?.updated);
		const playMethod = textOf(entry?.method, 40) || 'unknown';
		const transcoding = playMethod === 'Transcode';
		const qualityMbps = Number.isFinite(Number(entry?.qualityMbps)) && Number(entry.qualityMbps) > 0 ? Number(entry.qualityMbps) : null;
		const sourceMbps = Number.isFinite(Number(entry?.sourceMbps)) && Number(entry.sourceMbps) > 0 ? Number(entry.sourceMbps) : null;
		const conversionReason = textOf(entry?.conversionReason, 120);
		const transcodeReason = transcodeReasonFor({
			transcoding,
			reasons: conversionReason,
			sourceMbps,
			streamMbps: qualityMbps,
			audioMismatch: codecMismatch(entry?.audioCodec, entry?.targetAudioCodec),
			videoMismatch: codecMismatch(entry?.videoCodec, entry?.targetVideoCodec),
			subtitlesBurned: entry?.subtitlesBurned === true
		});
		return {
			who: textOf(entry?.personName) || (entry?.local || entry?.home ? 'Local access' : 'Unknown viewer'),
			device: textOf(entry?.deviceName) || 'Unknown device',
			client: textOf(entry?.method, 80) || 'Tellybox',
			route: textOf(entry?.mediaRoute, 20).toLowerCase() || (entry?.local || entry?.home ? 'local' : 'remote'),
			title: textOf(entry?.title) || 'Unknown title',
			series: '',
			state: textOf(entry?.state, 40) || 'playing',
			positionSeconds: Number.isFinite(Number(entry?.position)) ? Math.round(Number(entry.position)) : null,
			positionDeltaSeconds: null,
			stalled: false,
			lastUpdateAgeSeconds: Number.isFinite(updated) && updated > 0 ? Math.max(0, Math.round((Date.now() - updated) / 1000)) : null,
			playMethod,
			transcoding,
			transcodeReason,
			conversionReason,
			videoCodec: textOf(entry?.videoCodec, 30) || null,
			audioCodec: textOf(entry?.audioCodec, 30) || null,
			qualityMbps,
			sourceMbps,
			sourceBitrateMbps: null,
			streamBitrateMbps: null,
			video: null,
			audio: null,
			transcodeReasons: [],
			source: 'tellybox'
		};
	}
	function activityForSession(session, active) {
		const device = textOf(session?.DeviceName).toLowerCase();
		const who = textOf(session?.UserName).toLowerCase();
		const title = titleOf(session?.NowPlayingItem).toLowerCase();
		return active.find(entry => device && textOf(entry?.deviceName).toLowerCase() === device)
			|| active.find(entry => who && title && textOf(entry?.personName).toLowerCase() === who && textOf(entry?.title).toLowerCase().includes(title))
			|| active.find(entry => title && textOf(entry?.title).toLowerCase().includes(title))
			|| null;
	}
	async function collectPlayback() {
		let sessions;
		try { sessions = await jelly('/Sessions'); }
		catch { return { configured: false, reason: 'Jellyfin is not reachable.' }; }
		if (!Array.isArray(sessions)) return { configured: false, reason: 'Jellyfin returned an unreadable session list.' };
		const snapshot = activity?.snapshot?.() || {};
		const active = Array.isArray(snapshot.active) ? snapshot.active.filter(entry => entry && entry.purpose !== 'download') : [];
		const playing = sessions.filter(session => session?.NowPlayingItem && typeof session.NowPlayingItem === 'object').slice(0, 20);
		return { configured: true, sessions: playing, active, snapshot };
	}
	function playbackEntries(collection) {
		const entries = collection.sessions.map(session => ({
			session,
			row: sessionRow(session, activityForSession(session, collection.active))
		}));
		const seen = new Set(entries.map(entry => `${entry.row.who}|${entry.row.device}|${entry.row.title}`.toLowerCase()));
		for (const entry of collection.active) {
			const row = activityRow(entry);
			const key = `${row.who}|${row.device}|${row.title}`.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			entries.push({ session: null, row });
		}
		return entries.slice(0, 20);
	}
	async function serverEvidence(entries) {
		let upload = null;
		try { upload = Number(uploadLimit?.status?.().mbps); } catch { upload = null; }
		const rows = entries.map(entry => entry.row);
		const total = rows.filter(row => ['remote', 'relay'].includes(row.route))
			.reduce((sum, row) => sum + (Number(row.streamBitrateMbps) || 0), 0);
		let relay = null;
		try {
			const status = await relayStatus?.();
			if (status && typeof status === 'object') relay = { connected: status.connected === true };
		} catch { relay = { connected: false }; }
		const disk = await diskRoot(mediaRoot);
		return {
			uploadLimitMbps: Number.isFinite(upload) && upload > 0 ? upload : null,
			activeStreams: rows.length,
			totalStreamMbps: Math.round(total * 10) / 10,
			relay,
			diskFreeGb: disk ? Math.round(disk.free / 1e9 * 10) / 10 : null,
			load1: Math.round(os.loadavg()[0] * 100) / 100,
			loadScope: 'host load average',
			memoryUsedMb: Math.round(process.memoryUsage().rss / 1e6),
			memoryScope: 'Tellybox process RSS, not the Jellyfin transcode process'
		};
	}
	function findingsFor(row, server) {
		const findings = [];
		if (row.playMethod === 'Transcode' || row.transcodeReasons.length) {
			const target = [row.video, row.audio].filter(Boolean).join(' and ');
			findings.push(`Transcoding ${target || 'the stream'}${row.transcodeReasons.length ? ` (${row.transcodeReasons.join(', ')})` : ''}.`);
		}
		if (row.stalled) {
			findings.push(`Position has not advanced for ${row.stalledForSeconds ?? row.lastUpdateAgeSeconds ?? 0} seconds while state is playing.`);
		}
		if (['remote', 'relay'].includes(row.route) && server.uploadLimitMbps && server.totalStreamMbps > 0) {
			findings.push(server.totalStreamMbps > server.uploadLimitMbps
				? `Remote bitrate is ${server.totalStreamMbps} Mbps against a ${server.uploadLimitMbps} Mbps upload limit.`
				: `Remote bitrate is ${server.totalStreamMbps} Mbps, below the ${server.uploadLimitMbps} Mbps upload limit; bandwidth is not the constraint.`);
		}
		if (server.relay && server.relay.connected === false) findings.push('The relay reports disconnected.');
		if (server.diskFreeGb !== null && server.diskFreeGb < 10) findings.push(`Media disk has only ${server.diskFreeGb} GB free.`);
		const cpus = os.cpus().length || 1;
		if (server.load1 > cpus) findings.push(`Load average is ${server.load1} on ${cpus} CPUs.`);
		return findings;
	}
	// Recent playback rows, plus live-channel refusals. A play_failed record
	// carries the typed reason/category but no title, so it is matched on the
	// queried person or device, or on a title when the record has one.
	function activityRecentSnapshot() {
		try { return activity?.snapshot?.({ recentLimit: 200 }) || {}; } catch { return {}; }
	}
	function recentFor(query, title, snapshot = activityRecentSnapshot()) {
		const needle = String(query || '').toLowerCase();
		const target = String(title || '').toLowerCase();
		return (Array.isArray(snapshot.recent) ? snapshot.recent : [])
			.filter(entry => entry?.type === 'playback' || entry?.type === 'play_failed')
			.filter(entry => {
				const value = String(entry?.title || '').toLowerCase();
				if (entry.type === 'play_failed') {
					return (target && value.includes(target))
						|| (needle && (String(entry?.personName || '').toLowerCase().includes(needle)
							|| String(entry?.deviceName || '').toLowerCase().includes(needle)
							|| value.includes(needle)));
				}
				return (target && value.includes(target)) || (needle && (value.includes(needle) || String(entry?.personName || '').toLowerCase().includes(needle) || String(entry?.deviceName || '').toLowerCase().includes(needle)));
			})
			.slice(0, 10)
			.map(entry => entry.type === 'play_failed'
				? {
					time: Number(entry.time) || 0,
					type: 'play_failed',
					reason: textOf(entry.reason, 120),
					category: textOf(entry.category, 80),
					title: textOf(entry.title, 300)
				}
				: { time: Number(entry.time) || 0, type: entry.type, state: textOf(entry.state, 40), position: Number.isFinite(Number(entry.position)) ? Math.round(Number(entry.position)) : null, title: textOf(entry.title) });
	}
	// Count the refusals the server already recorded so "why won't it open"
	// has evidence even when the refusal is for a different channel than the
	// one being diagnosed. Reason and category only: no channel id.
	function playFailuresFor(snapshot = activityRecentSnapshot()) {
		const failures = (Array.isArray(snapshot.recent) ? snapshot.recent : []).filter(entry => entry?.type === 'play_failed');
		const byCategory = {};
		for (const entry of failures) {
			const category = textOf(entry.category, 80) || 'not reported';
			byCategory[category] = (byCategory[category] || 0) + 1;
		}
		return { count: failures.length, byCategory };
	}

	define('stack_status', 'Tellybox, Jellyfin, Dispatcharr, qBittorrent, Seerr, disk and *arr health. Read-only.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('stack_status', async () => {
		const [jellyfin, disk] = await Promise.all([jellyUp(), diskRoot(mediaRoot)]);
		const seerrOnline = await seerrUp();
		let qbit = { configured: false, up: false };
		try {
			const status = qbittorrent?.status?.() || {};
			qbit = { configured: status.configured === true, up: status.configured === true && status.state === 'ok', state: status.state || 'unknown' };
		} catch { /* ignore */ }
		let dispatch = { connected: false };
		try { dispatch = dispatcharr?.status?.() || dispatch; } catch { /* ignore */ }
		const config = arrConfigSync();
		const apps = Object.keys(config || {}).filter(app => ARR_APPS.includes(app)
			&& typeof config[app]?.url === 'string' && typeof config[app]?.key === 'string' && config[app].key);
		return {
			tellybox: { up: true, version },
			jellyfin: { up: jellyfin },
			dispatcharr: { up: dispatch.connected === true, authMode: dispatch.authMode || 'none', needsReconnect: dispatch.needsReconnect === true },
			qbittorrent: qbit,
			seerr: { configured: Boolean(seerrFile), up: seerrOnline },
			sonarr: { configured: apps.includes('sonarr') },
			radarr: { configured: apps.includes('radarr') },
			disk: disk ? { mediaFree: disk.free, mediaTotal: disk.total } : { configured: false }
		};
	}));

	define('watching_now', 'Who is watching what right now, from Jellyfin and Tellybox playback state. Read-only.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('watching_now', async () => {
		const collection = await collectPlayback();
		if (collection.configured === false) return collection;
		const rows = playbackEntries(collection).map(entry => entry.row).slice(0, 20);
		const transcoding = rows.filter(row => row.transcoding === true).length;
		const direct = rows.length - transcoding;
		return {
			count: rows.length,
			transcoding,
			direct,
			summary: rows.length
				? `${rows.length} active ${rows.length === 1 ? 'stream' : 'streams'}, ${transcoding} transcoding.`
				: 'No one is watching right now.',
			rows
		};
	}));

	define('transcode_status', 'Read-only transcode status for active streams: how many are transcoding, with the method, reason and codecs for each. No identifiers or addresses.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('transcode_status', async () => {
		const collection = await collectPlayback();
		if (collection.configured === false) return collection;
		const rows = playbackEntries(collection).slice(0, 20).map(({ row }) => ({
			title: row.title,
			who: row.who,
			device: row.device,
			method: row.playMethod,
			transcoding: row.transcoding === true,
			reason: row.transcodeReason || '',
			video: row.video || row.videoCodec || null,
			audio: row.audio || row.audioCodec || null,
			sourceMbps: row.sourceBitrateMbps ?? row.sourceMbps ?? null,
			streamMbps: row.streamBitrateMbps ?? row.qualityMbps ?? null,
			route: row.route
		}));
		if (!rows.length) {
			return { count: 0, transcoding: 0, direct: 0, rows: [], summary: 'Nothing is playing right now.' };
		}
		const transcoding = rows.filter(row => row.transcoding === true).length;
		return { count: rows.length, transcoding, direct: rows.length - transcoding, rows };
	}));

	define('guide_now', 'What is on now and next, with programme titles and times from the TV guide. Read-only.', {
		type: 'object', additionalProperties: false,
		properties: {
			channel: { type: 'string', maxLength: 100 },
			group: { type: 'string', maxLength: 100 },
			limit: { type: 'integer', minimum: 1, maximum: 50 }
		}
	}, args => safe('guide_now', async () => {
		if (typeof guide !== 'function') return { available: false, stale: false, fetchedAt: null, rows: [], hasMore: false, reason: 'The TV guide is not available.' };
		let data;
		try { data = await guide(); }
		catch { return { available: false, stale: false, fetchedAt: null, rows: [], hasMore: false, reason: 'The TV guide is not available.' }; }
		const available = data?.available === true;
		const fetchedAt = Number(data?.fetchedAt);
		const base = {
			available,
			stale: data?.stale === true,
			fetchedAt: Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : null
		};
		// Never invent a listing: an unavailable or stale guide returns its flags
		// with no rows. The assistant must say the listings are stale rather
		// than present old programme titles as current (deploy/agent/AGENTS.md).
		if (!available || base.stale) return { ...base, rows: [], hasMore: false };
		const channelFilter = string(args?.channel, 100).toLowerCase();
		const groupFilter = string(args?.group, 100).toLowerCase();
		const limit = integer(args?.limit, 25, 1, 50);
		const now = clock();
		const rows = (Array.isArray(data?.channels) ? data.channels : [])
			.filter(channel => channel && typeof channel === 'object')
			.filter(channel => {
				if (groupFilter && textOf(channel.Group, 100).toLowerCase() !== groupFilter) return false;
				if (!channelFilter) return true;
				return textOf(channel.Name, 200).toLowerCase().includes(channelFilter)
					|| String(channel.ChannelNumber ?? '') === channelFilter;
			})
			.map(channel => {
				const programmes = (Array.isArray(channel.programmes) ? channel.programmes : [])
					.map(programme => ({ programme, start: Date.parse(programme?.StartDate), end: Date.parse(programme?.EndDate) }))
					.filter(entry => Number.isFinite(entry.start) && Number.isFinite(entry.end) && entry.end > entry.start)
					.sort((left, right) => left.start - right.start);
				const current = programmes.find(entry => entry.start <= now && entry.end > now) || null;
				// `next` always follows the current programme. With nothing on now
				// it is simply the first later listing, and may be absent.
				const next = programmes.find(entry => entry.start >= (current ? current.end : now)) || null;
				return {
					channel: textOf(channel.Name, 200),
					number: textOf(String(channel.ChannelNumber ?? ''), 20),
					group: textOf(channel.Group, 100),
					now: guideProgramme(current?.programme),
					next: guideProgramme(next?.programme)
				};
			})
			// Without a filter this is a compact "what's on" list, so channels
			// with no current listing are omitted rather than padded with nulls.
			.filter(row => channelFilter || row.now);
		// A named channel may be hidden by the display schedule or an event
		// group. Say it is not on the guide right now; never imply that the
		// channel does not exist.
		if (channelFilter && !rows.length) {
			return { ...base, rows: [], hasMore: false, reason: 'That channel is not on the guide right now.' };
		}
		return { ...base, rows: rows.slice(0, limit), hasMore: rows.length > limit };
	}));

	define('recordings_status', 'Recording counts and rows with state, programme times and whether each is playable. Read-only.', {
		type: 'object', additionalProperties: false,
		properties: {
			state: { type: 'string', enum: ['scheduled', 'recording', 'completed', 'failed', 'cancelled', 'all'] },
			limit: { type: 'integer', minimum: 1, maximum: 50 }
		}
	}, args => safe('recordings_status', async () => {
		if (typeof recordings?.list !== 'function') return { configured: false };
		let items;
		// recordings.list() throws when Dispatcharr is unreachable. The agent
		// gets the same configured:false shape as every other typed read.
		try { items = await recordings.list(); } catch { return { configured: false }; }
		if (!Array.isArray(items)) return { configured: false };
		const wanted = string(args?.state, 20).toLowerCase() || 'all';
		const limit = integer(args?.limit, 20, 1, 50);
		const counts = { scheduled: 0, recording: 0, completed: 0, failed: 0, cancelled: 0 };
		const failed = [];
		for (const item of items) {
			const state = String(item?.State || '').toLowerCase();
			if (Object.hasOwn(counts, state)) counts[state] += 1;
			if (state === 'failed') failed.push(textOf(item?.Name, 300) || 'TV recording');
		}
		const matching = items.filter(item => wanted === 'all' || String(item?.State || '').toLowerCase() === wanted);
		matching.sort((left, right) => (Date.parse(right?.ProgrammeStart) || 0) - (Date.parse(left?.ProgrammeStart) || 0));
		const rows = matching.slice(0, limit).map(item => ({
			name: textOf(item?.Name, 300) || 'TV recording',
			channel: textOf(item?.ChannelName, 200),
			state: String(item?.State || 'unknown').toLowerCase(),
			programmeStart: textOf(item?.ProgrammeStart, 40) || null,
			programmeEnd: textOf(item?.ProgrammeEnd, 40) || null,
			playable: item?.Playable === true
		}));
		// hasMore means the caller is seeing a partial page, not that the
		// upstream list itself was truncated.
		return { counts, failed: failed.slice(0, 20), rows, hasMore: matching.length > limit, total: items.length, shown: rows.length };
	}));

	define('users_status', 'Counts of Tellybox devices, Jellyfin users and Dispatcharr accounts. No names, codes or addresses.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('users_status', async () => {
		const apps = readJsonSync(path.join(authDirectory || '.', 'apps.json'));
		const records = Object.values(apps && typeof apps === 'object' ? apps : {})
			.filter(value => value && typeof value === 'object' && !Array.isArray(value));
		const now = Date.now();
		const tellyboxDevices = { configured: true, total: records.length, approved: 0, pending: 0, revoked: 0, expired: 0, admins: 0, viewers: 0, other: 0 };
		for (const record of records) {
			const status = String(record.status || '').toLowerCase();
			const expires = Number(record.expires);
			if (status === 'revoked') tellyboxDevices.revoked += 1;
			else if (Number.isFinite(expires) && expires <= now) tellyboxDevices.expired += 1;
			else if (status === 'approved') {
				tellyboxDevices.approved += 1;
				if (record.role === 'admin') tellyboxDevices.admins += 1;
				else if (record.role === 'viewer') tellyboxDevices.viewers += 1;
				else tellyboxDevices.other += 1;
			} else if (status === 'pending') tellyboxDevices.pending += 1;
			else tellyboxDevices.other += 1;
		}

		let jellyfinUsers = { configured: false };
		try {
			const users = await jelly('/Users');
			if (!Array.isArray(users)) throw new Error('unreadable');
			jellyfinUsers = {
				configured: true,
				total: users.length,
				administrators: users.filter(user => user?.Policy?.IsAdministrator === true).length,
				disabled: users.filter(user => user?.Policy?.IsDisabled === true).length
			};
		} catch { jellyfinUsers = { configured: false }; }

		let dispatcharrAccounts = { configured: false };
		try {
			const rows = await dispatch.accounts();
			if (Array.isArray(rows)) {
				const active = rows.filter(row => row?.is_active === true).length;
				dispatcharrAccounts = {
					configured: true,
					total: rows.length,
					active,
					disabled: rows.length - active,
					error: rows.filter(row => String(row?.status || '').toLowerCase() === 'error').length
				};
			} else dispatcharrAccounts = dispatchView(rows);
		} catch { dispatcharrAccounts = { configured: false }; }

		return {
			tellyboxDevices,
			jellyfinUsers,
			dispatcharrAccounts,
			total: {
				tellyboxDevices: tellyboxDevices.total,
				jellyfinUsers: jellyfinUsers.total || 0,
				dispatcharrAccounts: dispatcharrAccounts.total || 0
			}
		};
	}));

	define('account_expiry', 'Admin-only access expiry per account, soonest first. Names only; no emails, addresses or identifiers.', {
		type: 'object', additionalProperties: false,
		properties: {
			soon: { type: 'integer', minimum: 0, maximum: 3650 },
			includeExpired: { type: 'boolean' }
		}
	}, args => safe('account_expiry', async () => {
		const data = await readJson(peopleFile);
		if (!data || typeof data !== 'object' || !data.users || typeof data.users !== 'object') return { configured: false };
		const soonDays = integer(args?.soon, 30, 0, 3650);
		const includeExpired = args?.includeExpired === true;
		const now = clock();
		const all = [];
		let unnamed = 0;
		for (const user of Object.values(data.users)) {
			if (!user || typeof user !== 'object') continue;
			const raw = user.expiry;
			const expires = typeof raw === 'number' && Number.isFinite(raw) ? raw
				: typeof raw === 'string' ? Date.parse(raw) : NaN;
			if (!Number.isFinite(expires)) continue;
			// people.json has no role field: an explicit owner flag is the only
			// role distinction it makes. Everything else is a member account.
			const name = String(user.name || '').trim();
			const named = Boolean(name) && !name.includes('@');
			if (!named) unnamed += 1;
			all.push({
				named,
				name: named ? name.slice(0, 120) : '',
				role: user.owner === true ? 'owner' : 'member',
				expires,
				expired: expires <= now
			});
		}
		const expiredCount = all.filter(row => row.expired).length;
		const soonCount = all.filter(row => !row.expired && row.expires - now <= soonDays * 86_400_000).length;
		const matching = all
			.filter(row => row.named && (row.expired
				? includeExpired
				: row.expires - now <= soonDays * 86_400_000))
			.sort((left, right) => left.expires - right.expires || left.name.localeCompare(right.name));
		const rows = matching.slice(0, 100).map(row => ({
			name: row.name,
			role: row.role,
			expires: new Date(row.expires).toISOString(),
			daysLeft: Math.ceil((row.expires - now) / 86_400_000),
			expired: row.expired
		}));
		// An unnamed account is counted, never given a fabricated name.
		// expiringTotal counts accounts that have an expiry at all; a null
		// expiry is not one of them. There is no paging, so rowsTruncated
		// only reports the 100-row cap.
		return { rows, expiredCount, soonCount, unnamed, expiringTotal: all.length, rowsTruncated: matching.length > rows.length };
	}));

	define('status_report', 'Admin-only, read-only Tellybox status report covering server and restarts, hostnames/TLS, assistant and relay, VPN egress and DNS, guide/EPG/3PM, playback, requests/recordings, accounts and expiry, scheduled jobs, storage and backups.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('status_report', async () => {
		const url = statusReportEndpoint(statusReportUrl);
		const token = statusReportToken(statusReportTokenFile);
		// Missing either half leaves the tool disabled. Never reveal which
		// setting is absent, the address or the token.
		if (!url || !token) return { configured: false, reason: STATUS_REPORT_UNCONFIGURED };
		let response;
		try {
			response = await statusFetcher(url, {
				method: 'GET',
				headers: { 'x-tellybox-status': token, Accept: 'application/json' },
				signal: AbortSignal.timeout(10_000),
				redirect: 'error'
			});
		} catch {
			return { ok: false, configured: true, error: STATUS_REPORT_UNAVAILABLE };
		}
		if (!response || response.ok !== true) {
			try { await response?.body?.cancel?.(); } catch { /* ignore */ }
			return { ok: false, configured: true, error: STATUS_REPORT_UNAVAILABLE };
		}
		let data;
		try { data = await response.json(); }
		catch { return { ok: false, configured: true, error: STATUS_REPORT_UNAVAILABLE }; }
		if (!data || typeof data !== 'object' || Array.isArray(data)) {
			return { ok: false, configured: true, error: STATUS_REPORT_UNAVAILABLE };
		}
		// Return the report fields only. The token, address and raw body never
		// leave the server, and upstream HTTP codes are never reported.
		const fails = Number(data.fails);
		const warns = Number(data.warns);
		return {
			generatedAt: textOf(data.generatedAt, 40),
			overall: textOf(data.overall, 20),
			fails: Number.isFinite(fails) && fails >= 0 ? Math.floor(fails) : 0,
			warns: Number.isFinite(warns) && warns >= 0 ? Math.floor(warns) : 0,
			message: statusReportText(data.message, 2_000),
			items: statusReportItems(data.items)
		};
	}));

	define('playback_diagnose', 'Admin-only buffering diagnosis for one user, device or title. Read-only evidence.', {
		type: 'object', additionalProperties: false,
		properties: {
			query: { type: 'string', maxLength: 200 },
			sessionId: { type: 'string', maxLength: 80 },
			sampleMs: { type: 'integer', minimum: 0, maximum: 3000 }
		}
	}, args => safe('playback_diagnose', async () => {
		const query = string(args?.query, 200);
		const sessionId = string(args?.sessionId, 80);
		if (!query && !sessionId) return { ok: false, error: 'Say which user, device or title to diagnose.' };
		const first = await collectPlayback();
		if (first.configured === false) return first;
		const entries = playbackEntries(first);
		const needle = query.toLowerCase();
		const matches = entries.filter(({ session, row }) => {
			if (sessionId) return String(session?.Id || '') === sessionId;
			return [row.who, row.device, row.client, row.title, row.series]
				.some(value => String(value || '').toLowerCase().includes(needle));
		});
		const evidence = await serverEvidence(entries);
		const snapshot = activityRecentSnapshot();
		const failures = playFailuresFor(snapshot);
		if (!matches.length) {
			return { query, count: 0, ambiguous: false, sessions: [], server: evidence, findings: [], recent: recentFor(query, undefined, snapshot), failures };
		}
		if (matches.length > 1) {
			return {
				query, count: matches.length, ambiguous: true,
				sessions: matches.slice(0, 20).map(entry => entry.row),
				server: evidence, findings: [], recent: recentFor(query, undefined, snapshot), failures
			};
		}
		const target = matches[0];
		const sampleMs = Math.min(3_000, Math.max(0, Number(args?.sampleMs) || 1_500));
		let row = { ...target.row };
		if (target.session && sampleMs > 0) {
			await sleep(sampleMs);
			const second = await collectPlayback();
			if (second.configured !== false) {
				const again = second.sessions.find(session => String(session?.Id || '') === String(target.session?.Id || ''));
				if (again) {
					const position = secondsOf(again.PlayState?.PositionTicks);
					if (row.positionSeconds !== null && position !== null) {
						row.positionDeltaSeconds = position - row.positionSeconds;
						row.positionSeconds = position;
						row.stalled = row.state === 'playing' && row.positionDeltaSeconds <= 0;
						if (row.stalled) row.stalledForSeconds = Math.max(1, Math.round(sampleMs / 1000), Number(row.lastUpdateAgeSeconds) || 0);
					}
				}
			}
		}
		return {
			query, count: 1, ambiguous: false,
			sessions: [row],
			server: evidence,
			findings: findingsFor(row, evidence),
			recent: recentFor(query, row.title, snapshot),
			failures
		};
	}));

	define('library_search', 'Search the Jellyfin library for films, series and episodes.', {
		type: 'object', additionalProperties: false,
		properties: { q: { type: 'string', maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
		required: ['q']
	}, args => safe('library_search', async () => {
		const query = string(args?.q, 200);
		if (!query) return { ok: false, error: 'Enter a title or name to search.' };
		const limit = integer(args?.limit, 20, 1, 50);
		const params = new URLSearchParams({ Recursive: 'true', SearchTerm: query, IncludeItemTypes: 'Movie,Series,Episode', Limit: String(limit), Fields: 'ProductionYear,ProviderIds' });
		const data = await jelly('/Items?' + params.toString());
		return {
			rows: (data.Items || []).map(item => pick(item, ['Id', 'Name', 'Type', 'ProductionYear', 'SeriesName', 'IndexNumber', 'ParentIndexNumber']))
		};
	}));

	define('library_presence', 'Check whether Jellyfin has a title, and return its type, path and identifiers.', {
		type: 'object', additionalProperties: false,
		properties: { id: { type: 'string', maxLength: 40 }, q: { type: 'string', maxLength: 200 } }
	}, args => safe('library_presence', async () => {
		const id = string(args?.id, 40);
		let item = null;
		if (/^[a-f0-9-]{32,36}$/i.test(id)) {
			try { item = await jelly('/Items/' + encodeURIComponent(id)); } catch { item = null; }
		} else {
			const query = string(args?.q, 200);
			if (!query) return { ok: false, error: 'Enter an item id or a title.' };
			const params = new URLSearchParams({ Recursive: 'true', SearchTerm: query, Limit: '5', Fields: 'Path,ProductionYear,ProviderIds' });
			const data = await jelly('/Items?' + params.toString());
			item = (data.Items || [])[0] || null;
		}
		if (!item) return { found: false };
		return {
			found: true,
			item: pick(item, ['Id', 'Name', 'Type', 'Path', 'LocationType', 'ProductionYear', 'SeriesName', 'IndexNumber', 'ParentIndexNumber', 'ProviderIds'])
		};
	}));

	define('title_lookup', 'Find a film or series by name in the local library and the request catalogue, with a link to open or request it. Read-only.', {
		type: 'object', additionalProperties: false,
		properties: { title: { type: 'string', maxLength: 200 }, type: { type: 'string', enum: ['movie', 'tv'] } },
		required: ['title']
	}, args => safe('title_lookup', async () => {
		const title = string(args?.title, 200);
		if (!title) return { ok: false, error: 'Enter a title.' };
		const type = string(args?.type, 8);
		const params = new URLSearchParams({ Recursive: 'true', SearchTerm: title, IncludeItemTypes: 'Movie,Series', Limit: '10', Fields: 'ProductionYear' });
		let local = [];
		try {
			const data = await jelly('/Items?' + params.toString());
			local = (data.Items || []).map(item => ({
				title: item.Name,
				year: item.ProductionYear || null,
				type: item.Type === 'Series' ? 'tv' : 'movie',
				where: 'library',
				link: '/?item=' + encodeURIComponent(item.Id)
			}));
		} catch { local = []; }
		let catalogue = [];
		if (seerrConfigured && seerr?.browse) {
			try {
				const found = await seerr.browse(title, 1, type === 'movie' ? 'movie' : type === 'tv' ? 'tv' : 'all');
				catalogue = (found.items || []).slice(0, 5).map(item => ({
					title: item.title,
					year: (item.date || '').slice(0, 4) || null,
					type: item.mediaType === 'tv' ? 'tv' : 'movie',
					where: item.watchId ? 'library' : item.vodAvailable ? 'streamed' : 'catalogue',
					requestable: item.requestable === true,
					link: item.watchId ? '/?item=' + encodeURIComponent(item.watchId)
						: item.vodAvailable && item.vodId ? '/?item=' + encodeURIComponent(item.vodId)
							: (item.mediaType === 'tv' ? '/discover?type=tv&title=' : '/discover?type=movie&title=') + encodeURIComponent(item.id)
				}));
			} catch { catalogue = []; }
		}
		return { title, local, catalogue, searchLink: '/search?q=' + encodeURIComponent(title) };
	}));

	define('downloads_status', 'Read the bounded qBittorrent queue with sanitized rows.', {
		type: 'object', additionalProperties: false,
		properties: {
			filter: { type: 'string', enum: ['all', 'downloading', 'stalled', 'queued', 'paused', 'error', 'completed'] },
			limit: { type: 'integer', minimum: 1, maximum: 200 }
		}
	}, args => safe('downloads_status', async () => {
		if (!qbittorrent?.list) return { configured: false };
		const limit = integer(args?.limit, 50, 1, 200);
		const data = await qbittorrent.list({ filter: args?.filter || 'all', limit });
		if (!data || data.configured === false) return { configured: false };
		const rows = (data.rows || []).map(row => ({
			hash: row.displayHash,
			name: row.name,
			state: row.state,
			stateBucket: row.stateBucket,
			stateLabel: row.stateLabel,
			progress: row.progress,
			size: row.size,
			downloaded: Math.round((Number(row.progress) || 0) * (Number(row.size) || 0)),
			speed: row.dlspeed,
			eta: row.eta,
			seeds: row.seeds,
			peers: row.peers,
			category: row.category,
			stalledFor: row.measuredNoProgressSeconds ?? null,
			needsAttention: row.needsAttention === true,
			duplicateRows: 1,
			uniqueSizeBytes: null
		}));
		// Error rows first even when qBittorrent does not mark them needsAttention:
		// error and missingFiles are the only states it puts in bucket `other`.
		const isError = row => ['error', 'missingfiles'].includes(String(row.state).toLowerCase());
		const order = { error: 0, downloading: 1, queued: 2, paused: 3, checking: 4, moving: 4, seeding: 5, completed: 5, other: 6 };
		rows.sort((left, right) => Number(isError(right)) - Number(isError(left))
			|| Number(right.needsAttention === true) - Number(left.needsAttention === true)
			|| (order[left.stateBucket] ?? 9) - (order[right.stateBucket] ?? 9)
			|| String(left.name).localeCompare(String(right.name)));
		const groups = new Map();
		for (const row of rows) {
			const key = row.hash || ('name:' + row.name);
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(row);
		}
		let uniqueSizeBytes = 0;
		for (const group of groups.values()) {
			const size = Math.max(0, ...group.map(row => Number(row.size) || 0));
			uniqueSizeBytes += size;
			group.forEach((row, index) => {
				row.duplicateRows = group.length;
				row.uniqueSizeBytes = index === 0 ? size : 0;
			});
		}
		const hasMore = data.page?.hasMore === true;
		return {
			summary: data.summary || null, rows, hasMore,
			state: data.state || 'unknown', uniqueSizeBytes, duplicateRowCount: rows.length - groups.size,
			uniqueSizeComplete: !hasMore, truncatedRows: hasMore
		};
	}));

	define('downloads_item', 'Read one qBittorrent row by hash prefix or exact name.', {
		type: 'object', additionalProperties: false,
		properties: { hash: { type: 'string', maxLength: 40 }, name: { type: 'string', maxLength: 300 } }
	}, args => safe('downloads_item', async () => {
		if (!qbittorrent?.list) return { configured: false };
		const hash = string(args?.hash, 40).toLowerCase();
		const name = string(args?.name, 300);
		if (!hash && !name) return { ok: false, error: 'Enter a hash prefix or an exact name.' };
		const data = await qbittorrent.list({ filter: 'all', limit: 200 });
		if (!data || data.configured === false) return { configured: false };
		const row = (data.rows || []).find(item => (hash && String(item.displayHash || '').toLowerCase().startsWith(hash)) || (name && item.name === name));
		if (!row) return { found: false };
		return {
			found: true,
			row: {
				hash: row.displayHash, name: row.name, state: row.state, stateLabel: row.stateLabel,
				progress: row.progress, size: row.size, totalSize: row.totalSize, speed: row.dlspeed,
				eta: row.eta, seeds: row.seeds, peers: row.peers, category: row.category,
				ratio: row.ratio, stalledFor: row.measuredNoProgressSeconds ?? null
			},
			fieldsUnavailable: ['savePath', 'contentPath', 'trackerStatus']
		};
	}));

	define('download_remove', 'Admin-only. Remove one qBittorrent torrent, or remove it and delete its files. Call without a token for a preview, then call again with the confirmationToken only after the owner explicitly says yes. Never chain or batch removals.', {
		type: 'object', additionalProperties: false,
		properties: {
			hash: { type: 'string', maxLength: 40 },
			name: { type: 'string', maxLength: 300 },
			action: { type: 'string', enum: ['remove', 'delete-files'] },
			confirmationToken: { type: 'string', maxLength: 64 }
		}
	}, args => safe('download_remove', async () => {
		if (!qbittorrent?.list || typeof qbittorrent.confirmation !== 'function' || typeof qbittorrent.commit !== 'function') {
			return { configured: false };
		}
		const now = clock();
		pruneWrites(now);
		const supplied = string(args?.confirmationToken, 64);
		if (supplied) {
			// Confirmation calls are deliberately token-first and must not be
			// able to start a fresh preview: a token that is unknown, expired,
			// replayed or for another action writes nothing.
			const taken = takeWriteToken(supplied, 'download', now);
			if (!taken) return { ok: false, error: CONFIRM_EXPIRED };
			const { token, entry } = taken;
			const action = string(args?.action, 20);
			if (action && action !== entry.action) return { ok: false, error: CONFIRM_MISMATCH };
			const hash = string(args?.hash, 40).toLowerCase();
			if (hash && !entry.hash.startsWith(hash)) return { ok: false, error: CONFIRM_MISMATCH };
			const name = string(args?.name, 300);
			if (name && name !== entry.name) return { ok: false, error: CONFIRM_MISMATCH };
			// Consume synchronously before the awaited write so a timeout,
			// replay or concurrent call cannot produce a second destructive
			// request.
			pendingWrites.delete(token);
			const result = await qbittorrent.commit({
				token: entry.qbToken,
				sessionToken: qbitSessionToken,
				verifyOwner: () => true
			});
			const sanitized = pick(result, ['ok', 'outcome', 'removed', 'deleteFiles', 'files', 'needsRecheck', 'verifiedAt', 'message']);
			if (typeof sanitized.message === 'string') sanitized.message = scrubText(sanitized.message).slice(0, 320);
			// Include the reviewed target so the audit line names what was
			// changed, not just that a write tool ran.
			return { write: true, action: entry.action, item: { hash: entry.hash, name: entry.name }, ...sanitized };
		}

		const action = string(args?.action, 20);
		if (!['remove', 'delete-files'].includes(action)) return { ok: false, error: 'Choose remove or delete-files.' };
		const hash = string(args?.hash, 40).toLowerCase();
		const name = string(args?.name, 300);
		if (!hash && !name) return { ok: false, error: 'Enter a hash prefix or an exact name.' };
		const data = await qbittorrent.list({ filter: 'all', limit: 200 });
		if (!data || data.configured === false) return { configured: false };
		const row = (data.rows || []).find(item => (hash && String(item.displayHash || '').toLowerCase().startsWith(hash)) || (name && item.name === name));
		if (!row) return { found: false };
		if (typeof row.id !== 'string' || !/^[a-f0-9]{32}$/.test(row.id)) {
			return { found: false, error: 'qBittorrent did not provide a confirmable row id.' };
		}
		let confirmed;
		try {
			// qBittorrent.confirmation() validates its own opaque 32-hex row id,
			// never the 8-character displayHash shown in lists.
			confirmed = await qbittorrent.confirmation({
				id: row.id,
				action,
				sessionToken: qbitSessionToken,
				verifyOwner: () => true
			});
		} catch (error) {
			if (error?.code === 'unconfigured') return { configured: false };
			throw error;
		}
		if (!confirmed?.token) throw new Error('qBittorrent did not return a confirmation.');
		const token = newWriteToken();
		const expiresAt = now + WRITE_CONFIRM_TTL_MS;
		pendingWrites.set(token, {
			kind: 'download',
			qbToken: confirmed.token,
			action,
			hash: String(row.displayHash || '').toLowerCase(),
			name: String(row.name || ''),
			expiresAt
		});
		return {
			write: true,
			needsConfirmation: true,
			confirmationToken: token,
			expiresAt,
			item: { hash: row.displayHash, name: row.name, state: row.state, size: row.size },
			action,
			warning: action === 'delete-files'
				? 'This removes the torrent from qBittorrent and deletes its downloaded files. File deletion cannot be undone and may affect shared or hardlinked library files.'
				: 'This removes the torrent from qBittorrent but keeps the downloaded files.'
		};
	}));

	define('download_pause', 'Admin-only. Pause or resume one qBittorrent torrent. Call without a token for a preview, then call again with the confirmationToken only after the owner explicitly says yes. Never chain or batch pauses or resumes.', {
		type: 'object', additionalProperties: false,
		properties: {
			hash: { type: 'string', maxLength: 40 },
			name: { type: 'string', maxLength: 300 },
			action: { type: 'string', enum: ['pause', 'resume'] },
			confirmationToken: { type: 'string', maxLength: 64 }
		},
		required: ['action']
	}, args => safe('download_pause', async () => {
		if (!qbittorrent?.list || typeof qbittorrent.confirmation !== 'function' || typeof qbittorrent.commit !== 'function') {
			return { configured: false };
		}
		const now = clock();
		pruneWrites(now);
		const supplied = string(args?.confirmationToken, 64);
		if (supplied) {
			// Confirmation calls are deliberately token-first and must not be
			// able to start a fresh preview: a token that is unknown, expired,
			// replayed or for another action writes nothing.
			const taken = takeWriteToken(supplied, 'download_pause', now);
			if (!taken) return { ok: false, error: CONFIRM_EXPIRED };
			const { token, entry } = taken;
			const action = string(args?.action, 20);
			if (action && action !== entry.action) return { ok: false, error: CONFIRM_MISMATCH };
			const hash = string(args?.hash, 40).toLowerCase();
			if (hash && !entry.hash.startsWith(hash)) return { ok: false, error: CONFIRM_MISMATCH };
			const name = string(args?.name, 300);
			if (name && name !== entry.name) return { ok: false, error: CONFIRM_MISMATCH };
			// Consume synchronously before the awaited write so a timeout,
			// replay or concurrent call cannot produce a second write request.
			pendingWrites.delete(token);
			const result = await qbittorrent.commit({
				token: entry.qbToken,
				sessionToken: qbitSessionToken,
				verifyOwner: () => true
			});
			const sanitized = pick(result, ['ok', 'outcome', 'action', 'paused', 'needsRecheck', 'verifiedAt', 'message']);
			if (typeof sanitized.message === 'string') sanitized.message = scrubText(sanitized.message).slice(0, 320);
			// Include the reviewed target so the audit line names what was
			// changed, not just that a write tool ran.
			return { write: true, action: entry.action, item: { hash: entry.hash, name: entry.name }, ...sanitized };
		}

		const action = string(args?.action, 20);
		if (!['pause', 'resume'].includes(action)) return { ok: false, error: 'Choose pause or resume.' };
		const hash = string(args?.hash, 40).toLowerCase();
		const name = string(args?.name, 300);
		if (!hash && !name) return { ok: false, error: 'Enter a hash prefix or an exact name.' };
		const data = await qbittorrent.list({ filter: 'all', limit: 200 });
		if (!data || data.configured === false) return { configured: false };
		const row = (data.rows || []).find(item => (hash && String(item.displayHash || '').toLowerCase().startsWith(hash)) || (name && item.name === name));
		if (!row) return { found: false };
		if (typeof row.id !== 'string' || !/^[a-f0-9]{32}$/.test(row.id)) {
			return { found: false, error: 'qBittorrent did not provide a confirmable row id.' };
		}
		let confirmed;
		try {
			// qBittorrent.confirmation() validates its own opaque 32-hex row id,
			// never the 8-character displayHash shown in lists.
			confirmed = await qbittorrent.confirmation({
				id: row.id,
				action,
				sessionToken: qbitSessionToken,
				verifyOwner: () => true
			});
		} catch (error) {
			if (error?.code === 'unconfigured') return { configured: false };
			throw error;
		}
		if (!confirmed?.token) throw new Error('qBittorrent did not return a confirmation.');
		const token = newWriteToken();
		const expiresAt = now + WRITE_CONFIRM_TTL_MS;
		pendingWrites.set(token, {
			kind: 'download_pause',
			qbToken: confirmed.token,
			action,
			hash: String(row.displayHash || '').toLowerCase(),
			name: String(row.name || ''),
			expiresAt
		});
		return {
			write: true,
			needsConfirmation: true,
			confirmationToken: token,
			expiresAt,
			item: { hash: row.displayHash, name: row.name, state: row.state, size: row.size },
			action,
			warning: action === 'pause'
				? 'This pauses the torrent in qBittorrent. Downloaded files are kept and the torrent can be resumed later.'
				: 'This resumes the torrent in qBittorrent. It may start downloading or seeding again immediately.'
		};
	}));

	define('download_recheck', 'Admin-only. Force qBittorrent to recheck one torrent and verify its downloaded files. Call without a token for a preview, then call again with the confirmationToken only after the owner explicitly says yes. Never chain or batch rechecks.', {
		type: 'object', additionalProperties: false,
		properties: {
			hash: { type: 'string', maxLength: 40 },
			name: { type: 'string', maxLength: 300 },
			confirmationToken: { type: 'string', maxLength: 64 }
		}
	}, args => safe('download_recheck', async () => {
		if (!qbittorrent?.list || typeof qbittorrent.confirmation !== 'function' || typeof qbittorrent.commit !== 'function') {
			return { configured: false };
		}
		const now = clock();
		pruneWrites(now);
		const supplied = string(args?.confirmationToken, 64);
		if (supplied) {
			// Confirmation calls are token-first and must not be able to start a
			// fresh preview: a token that is unknown, expired, replayed or for
			// another item writes nothing.
			const taken = takeWriteToken(supplied, 'download_recheck', now);
			if (!taken) return { ok: false, error: CONFIRM_EXPIRED };
			const { token, entry } = taken;
			const hash = string(args?.hash, 40).toLowerCase();
			if (hash && !entry.hash.startsWith(hash)) return { ok: false, error: CONFIRM_MISMATCH };
			const name = string(args?.name, 300);
			if (name && name !== entry.name) return { ok: false, error: CONFIRM_MISMATCH };
			// Consume synchronously before the awaited write so a timeout, replay
			// or concurrent call cannot produce a second recheck request.
			pendingWrites.delete(token);
			const result = await qbittorrent.commit({
				token: entry.qbToken,
				sessionToken: qbitSessionToken,
				verifyOwner: () => true
			});
			const sanitized = pick(result, ['ok', 'outcome', 'action', 'checking', 'needsRecheck', 'verifiedAt', 'message']);
			if (typeof sanitized.message === 'string') sanitized.message = scrubText(sanitized.message).slice(0, 320);
			// Include the reviewed target so the audit line names what was
			// changed, not just that a write tool ran.
			return { write: true, action: entry.action, item: { hash: entry.hash, name: entry.name }, ...sanitized };
		}

		const hash = string(args?.hash, 40).toLowerCase();
		const name = string(args?.name, 300);
		if (!hash && !name) return { ok: false, error: 'Enter a hash prefix or an exact name.' };
		const data = await qbittorrent.list({ filter: 'all', limit: 200 });
		if (!data || data.configured === false) return { configured: false };
		const row = (data.rows || []).find(item => (hash && String(item.displayHash || '').toLowerCase().startsWith(hash)) || (name && item.name === name));
		if (!row) return { found: false };
		if (typeof row.id !== 'string' || !/^[a-f0-9]{32}$/.test(row.id)) {
			return { found: false, error: 'qBittorrent did not provide a confirmable row id.' };
		}
		let confirmed;
		try {
			// qBittorrent.confirmation() validates its own opaque 32-hex row id
			// and refuses a torrent that is not in a recheckable state.
			confirmed = await qbittorrent.confirmation({
				id: row.id,
				action: 'recheck',
				sessionToken: qbitSessionToken,
				verifyOwner: () => true
			});
		} catch (error) {
			if (error?.code === 'unconfigured') return { configured: false };
			throw error;
		}
		if (!confirmed?.token) throw new Error('qBittorrent did not return a confirmation.');
		const token = newWriteToken();
		const expiresAt = now + WRITE_CONFIRM_TTL_MS;
		pendingWrites.set(token, {
			kind: 'download_recheck',
			qbToken: confirmed.token,
			action: 'recheck',
			hash: String(row.displayHash || '').toLowerCase(),
			name: String(row.name || ''),
			expiresAt
		});
		return {
			write: true,
			needsConfirmation: true,
			confirmationToken: token,
			expiresAt,
			item: { hash: row.displayHash, name: row.name, state: row.state, size: row.size },
			action: 'recheck',
			warning: 'This forces qBittorrent to recheck the torrent and verify its downloaded files. qBittorrent pauses the torrent while checking and resumes it afterwards.'
		};
	}));

	define('bandwidth_limit', 'Admin-only. Set the server upload cap in Mbps for all remote viewers, or remove it with clear:true. Call without a token for a preview, then call again with the confirmationToken only after the owner explicitly says yes. Never chain or batch limit changes.', {
		type: 'object', additionalProperties: false,
		properties: {
			mbps: { type: 'integer', minimum: 0, maximum: 1000 },
			clear: { type: 'boolean' },
			confirmationToken: { type: 'string', maxLength: 64 }
		}
	}, args => safe('bandwidth_limit', async () => {
		if (typeof uploadLimit?.status !== 'function' || typeof uploadLimit?.set !== 'function') {
			return { configured: false };
		}
		const now = clock();
		pruneWrites(now);
		const supplied = string(args?.confirmationToken, 64);
		if (supplied) {
			// Confirmation calls are deliberately token-first and must not be
			// able to start a fresh preview: a token that is unknown, expired,
			// replayed or for another value writes nothing.
			const taken = takeWriteToken(supplied, 'bandwidth_limit', now);
			if (!taken) return { ok: false, error: CONFIRM_EXPIRED };
			const { token, entry } = taken;
			if (args?.mbps !== undefined && args.mbps !== entry.mbps) return { ok: false, error: CONFIRM_MISMATCH };
			if (args?.clear !== undefined && (args.clear === true) !== (entry.mbps === 0)) return { ok: false, error: CONFIRM_MISMATCH };
			// Consume synchronously before the write so a replay or concurrent
			// call cannot produce a second limit change.
			pendingWrites.delete(token);
			// One argument only: uploadLimit.set keeps the existing schedule.
			const result = uploadLimit.set(entry.mbps);
			return {
				write: true,
				ok: true,
				action: entry.action,
				mbps: result.defaultMbps,
				currentMbps: result.mbps,
				schedulePeriods: Array.isArray(result.schedule) ? result.schedule.length : 0
			};
		}

		const clear = args?.clear === true;
		if (clear && args?.mbps !== undefined) return { ok: false, error: 'Choose either a mbps limit or clear:true, not both.' };
		const mbps = clear ? 0 : args?.mbps;
		// The same bounds upload-limit.mjs enforces, checked before any write.
		if (!Number.isInteger(mbps) || mbps < 0 || mbps > 1000) {
			return { ok: false, error: 'Enter a whole number from 1 to 1000 Mbps, or 0 for unlimited.' };
		}
		const status = uploadLimit.status();
		const periods = Array.isArray(status?.schedule) ? status.schedule.length : 0;
		const action = mbps === 0 ? 'clear' : 'set';
		const token = newWriteToken();
		const expiresAt = now + WRITE_CONFIRM_TTL_MS;
		pendingWrites.set(token, { kind: 'bandwidth_limit', mbps, action, expiresAt });
		return {
			write: true,
			needsConfirmation: true,
			confirmationToken: token,
			expiresAt,
			action,
			mbps,
			currentMbps: Number.isFinite(Number(status?.mbps)) ? Number(status.mbps) : null,
			currentDefaultMbps: Number.isFinite(Number(status?.defaultMbps)) ? Number(status.defaultMbps) : null,
			schedulePeriods: periods,
			warning: (action === 'clear'
				? 'This removes the upload cap. Remote media can then use the full upload bandwidth.'
				: `This caps the server's total upload for remote media at ${mbps} Mbps, shared by every viewer, not per device.`)
				+ (periods > 0 ? ' Scheduled upload periods still apply during their hours.' : '')
		};
	}));

	define('requests_status', 'Read Seerr requests with the existing availability labels, a one-call total, and an optional title match.', {
		type: 'object', additionalProperties: false,
		properties: {
			page: { type: 'integer', minimum: 1, maximum: 100 },
			q: { type: 'string', maxLength: 200 }
		}
	}, args => safe('requests_status', async () => {
		if (!seerrConfigured || !seerr?.requests) return { configured: false };
		const page = integer(args?.page, 1, 1, 100);
		const q = string(args?.q, 200).toLowerCase();
		const first = await seerr.requests(1);
		const totalPages = Math.max(1, Number(first?.pages) || 1);
		const pagesData = [first];
		let complete = totalPages <= 20;
		const readPages = Math.min(totalPages, 20);
		for (let current = 2; current <= readPages; current += 1) {
			try { pagesData.push(await seerr.requests(current)); }
			catch { complete = false; break; }
		}
		const items = pagesData.flatMap(data => Array.isArray(data?.items) ? data.items : []);
		const byStatus = {};
		for (const item of items) {
			const label = string(item?.statusLabel, 80) || 'Unknown';
			byStatus[label] = (byStatus[label] || 0) + 1;
		}
		const pageData = pagesData[page - 1] || { items: [] };
		const total = Number(first?.total);
		const rowOf = item => ({
			id: item.id, title: item.title, type: item.type, statusLabel: item.statusLabel,
			createdAt: item.createdAt || item.created || null,
			seasons: Array.isArray(item.seasons) ? item.seasons.slice(0, 20).map(season => pick(season, ['number', 'name', 'statusLabel'])) : []
		});
		// A title search reads the pages already fetched for the totals, so it
		// does not page through the catalogue by hand.
		const matched = q ? items.filter(item => String(item?.title || '').toLowerCase().includes(q)) : [];
		const rows = (q ? matched : (pageData.items || [])).slice(0, 20).map(rowOf);
		return {
			page,
			pages: totalPages,
			...(q ? { q: string(args?.q, 200), matched: matched.length } : {}),
			rows,
			totals: {
				requests: items.length,
				total: Number.isFinite(total) && total >= 0 ? total : null,
				byStatus, pagesRead: pagesData.length, complete
			}
		};
	}));

	define('request_title', 'Admin-only. Ask Seerr to add one film or TV show, optionally for specific seasons. Call without a token for a preview, then call again with the confirmationToken only after the owner explicitly says yes. Never chain or batch requests.', {
		type: 'object', additionalProperties: false,
		properties: {
			type: { type: 'string', enum: ['movie', 'tv'] },
			id: { type: ['integer', 'string'], minimum: 1, maximum: MAX_TMDB_ID },
			seasons: { type: 'array', items: { type: ['integer', 'string'] } },
			confirmationToken: { type: 'string', maxLength: 64 }
		}
	}, args => safe('request_title', async () => {
		if (!seerrConfigured || typeof seerr?.request !== 'function') return { configured: false };
		const now = clock();
		pruneWrites(now);
		const supplied = string(args?.confirmationToken, 64);
		if (supplied) {
			const taken = takeWriteToken(supplied, 'request', now);
			if (!taken) return { ok: false, error: CONFIRM_EXPIRED };
			const { token, entry } = taken;
			const type = string(args?.type, 8).toLowerCase();
			if (type && type !== entry.type) return { ok: false, error: CONFIRM_MISMATCH };
			if (args?.id !== undefined && positiveId(args.id) !== entry.id) return { ok: false, error: CONFIRM_MISMATCH };
			if (args?.seasons !== undefined) {
				const seasons = entry.type === 'tv' ? seasonList(args.seasons) : [];
				if (entry.type === 'tv' ? !sameSeasons(seasons, entry.seasons) : Array.isArray(args.seasons) && args.seasons.length > 0) {
					return { ok: false, error: CONFIRM_MISMATCH };
				}
			}
			// Consume before the request so a replay or concurrent call cannot
			// create a second Seerr request.
			pendingWrites.delete(token);
			const body = entry.type === 'tv'
				? { type: entry.type, id: entry.id, seasons: entry.seasons }
				: { type: entry.type, id: entry.id };
			const result = await seerr.request(body, {
				personName: 'Tellybox assistant',
				deviceName: 'Assistant',
				ip: 'agent'
			});
			const item = result?.item && typeof result.item === 'object' ? result.item : {};
			const message = typeof result?.message === 'string' ? scrubText(result.message).slice(0, 320) : null;
			return {
				write: true,
				ok: true,
				created: result?.created === true,
				type: entry.type,
				id: entry.id,
				title: textOf(item.title, 300) || entry.title || null,
				statusLabel: textOf(item.statusLabel, 80) || null,
				seasons: entry.seasons,
				message
			};
		}

		const type = string(args?.type, 8).toLowerCase();
		if (!['movie', 'tv'].includes(type)) return { ok: false, error: 'Choose movie or tv.' };
		const id = positiveId(args?.id);
		if (!id) return { ok: false, error: 'Enter a valid Seerr or TMDB id.' };
		const seasons = type === 'tv' ? seasonList(args?.seasons) : [];
		if (type === 'tv' && !seasons) return { ok: false, error: 'Choose at least one valid season number.' };
		let details = null;
		if (typeof seerr?.details === 'function') details = await seerr.details(type, id);
		const seasonRows = type === 'tv'
			? seasons.map(number => {
				const found = Array.isArray(details?.seasons) ? details.seasons.find(season => Number(season?.number) === number) : null;
				return found
					? { number, name: textOf(found.name, 120) || null, statusLabel: textOf(found.statusLabel, 80) || null, requestable: found.requestable === true }
					: { number };
			})
			: [];
		const status = Number(details?.status);
		const token = newWriteToken();
		const expiresAt = now + WRITE_CONFIRM_TTL_MS;
		pendingWrites.set(token, {
			kind: 'request',
			type,
			id,
			seasons,
			title: textOf(details?.title, 300),
			expiresAt
		});
		return {
			write: true,
			needsConfirmation: true,
			confirmationToken: token,
			expiresAt,
			type,
			id,
			title: textOf(details?.title, 300) || null,
			status: Number.isFinite(status) ? status : null,
			statusLabel: textOf(details?.statusLabel, 80) || null,
			requestable: details?.requestable === true,
			seasons: seasonRows,
			warning: type === 'tv'
				? `This asks Seerr to add ${seasons.length === 1 ? 'one season' : seasons.length + ' seasons'} of this series to the request list. It does not download or grant playback immediately.`
				: 'This asks Seerr to add this film to the request list. It does not download or grant playback immediately.'
		};
	}));

	define('dispatcharr_channels', 'List Dispatcharr live channels. No stream URLs or credentials.', {
		type: 'object', additionalProperties: false,
		properties: {
			q: { type: 'string', maxLength: 100 }, group: { type: 'string', maxLength: 100 },
			page: { type: 'integer', minimum: 1, maximum: 100 }
		}
	}, args => safe('dispatcharr_channels', () => dispatch.channels(args)));

	define('dispatcharr_health', 'Dispatcharr account, channel, stream and EPG summary.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('dispatcharr_health', async () => dispatchView(await dispatch.health())));

	define('dispatcharr_accounts', 'Dispatcharr source accounts, without URLs or credentials.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('dispatcharr_accounts', async () => {
		const rows = await dispatch.accounts();
		return Array.isArray(rows) ? { rows } : dispatchView(rows);
	}));

	define('dispatcharr_streams', 'Dispatcharr streams, without the URL column.', {
		type: 'object', additionalProperties: false,
		properties: {
			account: { type: ['string', 'integer'], maxLength: 100 }, stale: { type: 'boolean' },
			q: { type: 'string', maxLength: 100 }, page: { type: 'integer', minimum: 1, maximum: 100 }
		}
	}, args => safe('dispatcharr_streams', () => dispatch.streams(args)));

	define('dispatcharr_epg', 'Dispatcharr EPG mapping rows, without provider URLs.', {
		type: 'object', additionalProperties: false,
		properties: {
			channel: { type: 'string', maxLength: 100 }, date: { type: 'string', maxLength: 40 },
			page: { type: 'integer', minimum: 1, maximum: 100 }
		}
	}, args => safe('dispatcharr_epg', () => dispatch.epg(args)));

	define('arr_queue', 'Read the Sonarr or Radarr queue.', {
		type: 'object', additionalProperties: false,
		properties: {
			app: { type: 'string', enum: ['sonarr', 'radarr'] },
			status: { type: 'string', enum: ['downloading', 'queued', 'failed', 'completed'] },
			limit: { type: 'integer', minimum: 1, maximum: 100 }
		},
		required: ['app']
	}, args => safe('arr_queue', async () => {
		const app = string(args?.app, 20);
		if (!['sonarr', 'radarr'].includes(app)) return { ok: false, error: 'Choose sonarr or radarr.' };
		const result = await arr.queue(app, { status: args?.status });
		if (result.configured === false || result.ok === false) return result;
		const requested = Number(args?.limit);
		const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 25;
		const allRows = Array.isArray(result.rows) ? result.rows : [];
		const rows = allRows.slice(0, limit);
		const truncatedRows = allRows.length > limit;
		return {
			app, ...result, rows, limit,
			hasMore: result.hasMore === true || truncatedRows,
			truncatedRows,
			uniqueSizeComplete: result.uniqueSizeComplete === true && !truncatedRows
		};
	}));

	define('arr_history', 'Read the last Sonarr or Radarr history events, including import failures.', {
		type: 'object', additionalProperties: false,
		properties: {
			app: { type: 'string', enum: ['sonarr', 'radarr'] }, itemId: { type: 'integer', minimum: 1 },
			since: { type: ['string', 'number'], maxLength: 40 }, eventType: { type: 'string', maxLength: 40 }
		},
		required: ['app']
	}, args => safe('arr_history', async () => {
		const app = string(args?.app, 20);
		if (!['sonarr', 'radarr'].includes(app)) return { ok: false, error: 'Choose sonarr or radarr.' };
		const result = await arr.history(app, { itemId: args?.itemId, since: args?.since, eventType: args?.eventType });
		return result.configured === false || result.ok === false ? result : { app, ...result };
	}));

	define('arr_wanted', 'Read the Sonarr or Radarr missing/wanted list.', {
		type: 'object', additionalProperties: false,
		properties: { app: { type: 'string', enum: ['sonarr', 'radarr'] }, page: { type: 'integer', minimum: 1, maximum: 100 } },
		required: ['app']
	}, args => safe('arr_wanted', async () => {
		const app = string(args?.app, 20);
		if (!['sonarr', 'radarr'].includes(app)) return { ok: false, error: 'Choose sonarr or radarr.' };
		const page = integer(args?.page, 1, 1, 100);
		const result = await arr.wanted(app, page);
		return result.configured === false || result.ok === false ? result : { app, page, ...result };
	}));

	define('arr_health', 'Read Sonarr or Radarr health checks.', {
		type: 'object', additionalProperties: false,
		properties: { app: { type: 'string', enum: ['sonarr', 'radarr'] } }, required: ['app']
	}, args => safe('arr_health', async () => {
		const app = string(args?.app, 20);
		if (!['sonarr', 'radarr'].includes(app)) return { ok: false, error: 'Choose sonarr or radarr.' };
		const result = await arr.health(app);
		return result.configured === false || result.ok === false ? result : { app, ...result };
	}));

	define('arr_indexers', 'Read Prowlarr indexers without their settings or keys.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('arr_indexers', () => arr.indexers()));

	define('disk_status', 'Free space for the media, download and backup roots, plus the largest entries.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('disk_status', async () => {
		const roots = { media: mediaRoot, download: downloadRoot, backup: backupRoot };
		const result = {};
		for (const [name, root] of Object.entries(roots)) {
			const info = await diskRoot(root);
			if (!info) { result[name] = { configured: false }; continue; }
			result[name] = { total: info.total, free: info.free, largest: await largest(root) };
		}
		return result;
	}));

	define('logs_tail', 'Read the last lines of an allowlisted service log. Secrets are redacted.', {
		type: 'object', additionalProperties: false,
		properties: {
			service: { type: 'string', enum: SERVICES },
			lines: { type: 'integer', minimum: 1, maximum: 200 }
		},
		required: ['service']
	}, args => safe('logs_tail', async () => {
		const service = string(args?.service, 20);
		const file = logFiles[service];
		if (!file) return { configured: false, reason: 'No log file is mounted for ' + (service || 'that service') + '.' };
		const count = integer(args?.lines, 80, 1, 200);
		let text = '';
		try {
			const info = await stat(file);
			if (info.size === 0) return { configured: false, reason: 'The log file is empty; no stable Tellybox log is mounted.' };
			const start = Math.max(0, info.size - 512 * 1024);
			const { open } = await import('node:fs/promises');
			const handle = await open(file, 'r');
			try {
				const buffer = Buffer.alloc(info.size - start);
				await handle.read(buffer, 0, buffer.length, start);
				text = buffer.toString('utf8');
			} finally { await handle.close(); }
		} catch {
			return { configured: false, reason: 'The log file could not be read.' };
		}
		const lines = text.replace(/\r\n/g, '\n').split('\n').filter(Boolean).slice(-count).map(line => scrubText(line).slice(0, 2_000));
		return { service, lines };
	}));

	define('containers_status', 'Docker container status through a read-only socket proxy.', {
		type: 'object', additionalProperties: false, properties: {}
	}, () => safe('containers_status', async () => ({ configured: false, reason: 'No Docker socket proxy is configured. The raw socket is deliberately not mounted.' })));

	return {
		definitions: [...tools.values()].map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
		names: [...tools.keys()],
		async call(name, args = {}) {
			// MCP exposes these as tellybox_<name>; accept either spelling for
			// direct in-process callers and tests.
			const key = typeof name === 'string' && name.startsWith('tellybox_') ? name.slice('tellybox_'.length) : name;
			const tool = tools.get(key);
			if (!tool) return { ok: false, error: 'Unknown tool.' };
			const result = await tool.handler(args || {});
			const meta = {
				rows: Array.isArray(result?.rows) ? result.rows.length : undefined,
				configured: result?.configured !== false
			};
			if (result?.write === true) {
				meta.write = true;
				if (result.needsConfirmation === true) meta.preview = true;
				if (typeof result.action === 'string') meta.action = result.action;
				if (typeof result.item?.hash === 'string') meta.hash = result.item.hash;
				if (typeof result.item?.name === 'string') meta.name = result.item.name.slice(0, 300);
				if (typeof result.type === 'string') meta.mediaType = result.type;
				if (Number.isSafeInteger(result.id)) meta.mediaId = result.id;
				if (Array.isArray(result.seasons)) meta.seasons = result.seasons.slice(0, 100);
				if (typeof result.created === 'boolean') meta.created = result.created;
				if (Number.isSafeInteger(result.mbps)) meta.mbps = result.mbps;
			}
			audit(key, meta);
			return result;
		}
	};
}
