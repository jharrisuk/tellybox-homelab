import { readFileSync } from 'node:fs';

// Read-only playback gate for a Tellybox deployment. It never mutates anything:
// it reads the in-container Jellyfin configuration, asks Jellyfin for sessions,
// asks Tellybox for its activity summary, and exits 0 only when both agree that
// nothing is playing and no download is active.
//
// Run inside the running container (the compose tag is only retagged after the
// gate passes):
//   docker exec -e DEPLOY_GATE_MAIN=1 -i tellybox \
//     node --input-type=module - < deploy-gate.mjs
//
// Exit 0: idle, 1: busy, 2: unknown/error. The single stdout line is stable:
//   idle jellyfin=0 tellybox=0 downloads=0
//   busy jellyfin=1 tellybox=1 downloads=0
//   unknown reason=jellyfin_http_503

const CONFIGURATION_PATH = '/config/configuration.json';
const CONNECTION_PATH = '/config/media/connection.json';
const ACTIVITY_URL = 'http://127.0.0.1:8082/api/activity/summary';
const DEFAULT_TIMEOUT_MS = 8000;

export const EXIT_CODES = Object.freeze({ idle: 0, busy: 1, unknown: 2 });

// JSON.parse with a non-throwing result so callers can turn malformed bodies
// into an explicit UNKNOWN instead of a default of zero.
export function parseJson(text) {
	if (typeof text !== 'string') return { ok: false };
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

// Jellyfin base URL and API token from the two container configuration files.
// A missing, empty or non-string value fails closed.
export function jellyfinConnection(configuration, connection) {
	const url = configuration?.services?.jellyfin?.url;
	const token = connection?.token;
	if (typeof url !== 'string' || typeof token !== 'string') return null;
	const baseUrl = url.trim().replace(/\/+$/, '');
	if (!baseUrl || !token.trim()) return null;
	return { baseUrl, token: token.trim() };
}

// Count sessions that report a NowPlayingItem. Every entry must be a plain
// object; a malformed list is UNKNOWN rather than an idle result.
export function countActiveJellyfinSessions(sessions) {
	if (!Array.isArray(sessions)) return null;
	let active = 0;
	for (const session of sessions) {
		if (session === null || typeof session !== 'object' || Array.isArray(session)) return null;
		if (session.NowPlayingItem) active += 1;
	}
	return active;
}

// The Tellybox summary must be an object with integer, non-negative counters.
export function parseActivitySummary(summary) {
	if (summary === null || typeof summary !== 'object' || Array.isArray(summary)) return null;
	const stats = summary.stats;
	if (stats === null || typeof stats !== 'object' || Array.isArray(stats)) return null;
	const { active, downloads } = stats;
	if (!Number.isInteger(active) || active < 0) return null;
	if (!Number.isInteger(downloads) || downloads < 0) return null;
	return { active, downloads };
}

function httpReason(prefix, status) {
	return Number.isInteger(status) && status >= 100 && status <= 599
		? `${prefix}_http_${status}`
		: `${prefix}_http`;
}

// Parse a fetched Jellyfin response. `ok` is the HTTP response flag and `text`
// is the raw body, so this stays pure and testable without a network.
export function readJellyfinResponse(response) {
	if (!response || response.ok !== true) return { ok: false, reason: httpReason('jellyfin', response?.status) };
	const parsed = parseJson(response.text);
	if (!parsed.ok) return { ok: false, reason: 'jellyfin_json' };
	const active = countActiveJellyfinSessions(parsed.value);
	if (active === null) return { ok: false, reason: 'jellyfin_shape' };
	return { ok: true, active };
}

// Parse a fetched Tellybox activity summary with the same fail-closed rules.
export function readActivityResponse(response) {
	if (!response || response.ok !== true) return { ok: false, reason: httpReason('tellybox', response?.status) };
	const parsed = parseJson(response.text);
	if (!parsed.ok) return { ok: false, reason: 'tellybox_json' };
	const stats = parseActivitySummary(parsed.value);
	if (!stats) return { ok: false, reason: 'tellybox_stats' };
	return { ok: true, active: stats.active, downloads: stats.downloads };
}

// Decision is idle only for three known zero counters. Anything that reached
// this function with a bad count is UNKNOWN, never idle.
export function decide({ jellyfin, tellybox, downloads } = {}) {
	const counts = [jellyfin, tellybox, downloads];
	if (!counts.every(value => Number.isInteger(value) && value >= 0)) {
		return { status: 'unknown', reason: 'counts' };
	}
	if (jellyfin === 0 && tellybox === 0 && downloads === 0) return { status: 'idle' };
	return { status: 'busy', jellyfin, tellybox, downloads };
}

function safeReason(reason) {
	const value = typeof reason === 'string' ? reason : 'gate_error';
	const cleaned = value
		.toLowerCase()
		.replace(/[^a-z0-9_.-]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, 80);
	return cleaned || 'gate_error';
}

// Exactly one compact line, with untrusted reason text reduced to a token so a
// malformed response cannot inject new lines or echo a token into deploy logs.
export function formatDecision(decision) {
	if (decision?.status === 'idle') return 'idle jellyfin=0 tellybox=0 downloads=0';
	if (decision?.status === 'busy') {
		const counts = [decision.jellyfin, decision.tellybox, decision.downloads];
		if (counts.every(value => Number.isInteger(value) && value >= 0)) {
			return `busy jellyfin=${decision.jellyfin} tellybox=${decision.tellybox} downloads=${decision.downloads}`;
		}
		return 'unknown reason=counts';
	}
	return `unknown reason=${safeReason(decision?.reason)}`;
}

export function exitCodeFor(decision) {
	if (decision?.status === 'busy') {
		const counts = [decision.jellyfin, decision.tellybox, decision.downloads];
		if (!counts.every(value => Number.isInteger(value) && value >= 0)) return EXIT_CODES.unknown;
	}
	return Object.hasOwn(EXIT_CODES, decision?.status) ? EXIT_CODES[decision.status] : EXIT_CODES.unknown;
}

async function fetchResponse(fetchImpl, url, init, timeoutMs) {
	try {
		const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
			? AbortSignal.timeout(timeoutMs)
			: undefined;
		const response = await fetchImpl(url, { ...init, ...(signal ? { signal } : {}) });
		const text = await response.text();
		return { ok: response.ok === true, status: response.status, text };
	} catch {
		return { ok: false, status: 0, text: '' };
	}
}

// CLI main. It returns the exit code and prints the single status line; the
// guard at the bottom applies the code only when invoked through docker exec.
export async function main(options = {}) {
	const {
		configurationPath = CONFIGURATION_PATH,
		connectionPath = CONNECTION_PATH,
		activityUrl = ACTIVITY_URL,
		timeoutMs = DEFAULT_TIMEOUT_MS,
		readFile = readFileSync,
		fetchImpl = globalThis.fetch,
		stdout = process.stdout
	} = options;

	const finish = decision => {
		stdout.write(`${formatDecision(decision)}\n`);
		return exitCodeFor(decision);
	};
	const unknown = reason => finish({ status: 'unknown', reason });

	if (typeof fetchImpl !== 'function') return unknown('fetch');

	let configuration;
	try {
		const parsed = parseJson(readFile(configurationPath, 'utf8'));
		if (!parsed.ok) return unknown('configuration_json');
		configuration = parsed.value;
	} catch {
		return unknown('configuration');
	}

	let connection;
	try {
		const parsed = parseJson(readFile(connectionPath, 'utf8'));
		if (!parsed.ok) return unknown('connection_json');
		connection = parsed.value;
	} catch {
		return unknown('connection');
	}

	const credentials = jellyfinConnection(configuration, connection);
	if (!credentials) return unknown('config_jellyfin');

	const [jellyfinResponse, activityResponse] = await Promise.all([
		fetchResponse(fetchImpl, `${credentials.baseUrl}/Sessions`, {
			headers: { 'X-Emby-Token': credentials.token }
		}, timeoutMs),
		fetchResponse(fetchImpl, activityUrl, {}, timeoutMs)
	]);

	const jellyfin = readJellyfinResponse(jellyfinResponse);
	if (!jellyfin.ok) return unknown(jellyfin.reason);
	const activity = readActivityResponse(activityResponse);
	if (!activity.ok) return unknown(activity.reason);

	return finish(decide({
		jellyfin: jellyfin.active,
		tellybox: activity.active,
		downloads: activity.downloads
	}));
}

if (process.env.DEPLOY_GATE_MAIN === '1') {
	main().then(
		code => {
			process.exitCode = code;
		},
		() => {
			process.stdout.write('unknown reason=gate_error\n');
			process.exitCode = EXIT_CODES.unknown;
		}
	);
}
