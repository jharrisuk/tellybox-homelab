// Typed, read-only *arr adapter for the Tellybox assistant.
//
// Sonarr and Radarr expose queue, history, wanted and health. Prowlarr is used
// only for its indexer list and Bazarr only for its status. Credentials come
// from the caller-supplied `config()`: the existing data/insights.json, with an
// optional auth-data/arr.json override for Prowlarr/Bazarr. The agent gets
// bounded JSON, never a key, a download URL or a tracker announce string.
//
// v1 is read-only. No remove, retry, search, import or refresh request is made.

const APPS = new Set(['sonarr', 'radarr', 'prowlarr', 'bazarr']);
const LIBRARY_APPS = new Set(['sonarr', 'radarr']);
const MAX_ROWS = 100;
const HISTORY_ROWS = 50;
const WANTED_ROWS = 50;
const MAX_STRING = 600;
const REQUEST_TIMEOUT = 12_000;

const ALLOWED_PATHS = {
	sonarr: ['/api/v3/'],
	radarr: ['/api/v3/'],
	prowlarr: ['/api/v1/indexer'],
	bazarr: ['/api/system/status']
};

const DENIED_KEYS = new Set([
	'downloadurl', 'magneturl', 'infohash', 'url', 'key', 'apikey', 'fields',
	'password', 'passkey', 'token', 'secret', 'authorization', 'cookie',
	'username', 'host', 'guid'
]);

function normalizedKey(key) {
	return String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function deniedKey(key) {
	const normalized = normalizedKey(key);
	if (DENIED_KEYS.has(normalized)) return true;
	// Also drop variants such as wikiUrl, sonarrKey or refreshToken.
	return /(?:url|key|token|secret|password|hash)$/.test(normalized);
}

// Strip anything that could carry a credential, a download link or a tracker
// announce URL out of a free-text field such as an error message.
function cleanText(value) {
	let text = String(value ?? '');
	text = text.replace(/\b(?:https?|udp):\/\/[^\s"'<>]+/gi, '[url]');
	text = text.replace(/\bmagnet:\?[^\s"'<>]+/gi, '[magnet]');
	text = text.replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/announce\S*/gi, '[tracker]');
	text = text.replace(/\b(?:info[_-]?hash|passkey|api[_-]?key|apikey|key|token|secret|password)\b\s*[:=]\s*[^\s,;&]+/gi, '[redacted]');
	text = text.replace(/\b[a-f0-9]{40,64}\b/gi, '[hash]');
	return text.slice(0, MAX_STRING);
}

function safeValue(value, depth = 0) {
	if (depth > 5) return '[omitted]';
	if (typeof value === 'string') return cleanText(value);
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'boolean' || value === null) return value;
	if (Array.isArray(value)) return value.slice(0, MAX_ROWS).map(item => safeValue(item, depth + 1));
	if (value && typeof value === 'object') {
		const result = {};
		let count = 0;
		for (const [key, item] of Object.entries(value)) {
			if (deniedKey(key)) continue;
			if (count++ >= 40) break;
			result[key] = safeValue(item, depth + 1);
		}
		return result;
	}
	return null;
}

function pick(row, keys) {
	const result = {};
	if (!row || typeof row !== 'object') return result;
	for (const key of keys) {
		const value = row[key];
		if (value === undefined || value === null) continue;
		result[key] = safeValue(value);
	}
	return result;
}

function rowsOf(data) {
	if (Array.isArray(data)) return data;
	if (Array.isArray(data?.records)) return data.records;
	if (Array.isArray(data?.results)) return data.results;
	if (Array.isArray(data?.items)) return data.items;
	if (Array.isArray(data?.data)) return data.data;
	return [];
}

function label(value) {
	if (value === undefined || value === null) return null;
	if (typeof value === 'string') return cleanText(value);
	if (typeof value === 'object') return cleanText(value.name || value.label || value.implementation || '');
	return null;
}

function amount(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function integer(value, fallback, min, max) {
	const number = Number(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(number)));
}

function token(value, max = 40) {
	if (typeof value !== 'string') return '';
	return value.trim().slice(0, max);
}

function parseSince(value) {
	if (value === undefined || value === null || value === '') return { ok: true, at: null };
	if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, at: value < 1e12 ? value * 1000 : value };
	const text = token(value, 40);
	if (!text) return { ok: true, at: null };
	const relative = /^(\d{1,4})(m|h|d)$/i.exec(text);
	if (relative) {
		const scale = { m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2].toLowerCase()];
		return { ok: true, at: Date.now() - Number(relative[1]) * scale };
	}
	if (/^\d+$/.test(text)) {
		const number = Number(text);
		return { ok: true, at: number < 1e12 ? number * 1000 : number };
	}
	const at = Date.parse(text);
	return Number.isFinite(at) ? { ok: true, at } : { ok: false, at: null };
}

function messageOf(row) {
	if (row?.errorMessage !== undefined && row?.errorMessage !== null) return cleanText(row.errorMessage);
	const messages = row?.statusMessages;
	if (!Array.isArray(messages)) return null;
	const text = messages.map(item => {
		if (typeof item === 'string') return item;
		if (Array.isArray(item?.messages)) return item.messages.join('; ');
		return item?.title || item?.message || '';
	}).filter(Boolean).join('; ');
	return text ? cleanText(text) : null;
}

function invalidApp(app) {
	return { ok: false, error: app ? 'Choose sonarr, radarr, prowlarr or bazarr.' : 'Choose an app.' };
}

function libraryOnly(app) {
	return { ok: false, error: 'That read is only available for sonarr and radarr.' };
}

export function createArr({ config, fetcher = fetch } = {}) {
	function appConfig(app) {
		let data;
		try { data = typeof config === 'function' ? config() : config; }
		catch { return null; }
		if (!data || typeof data !== 'object') return null;
		const entry = data[app];
		if (!entry || typeof entry !== 'object') return null;
		const url = typeof entry.url === 'string' ? entry.url.trim() : '';
		const key = typeof entry.key === 'string' ? entry.key.trim() : '';
		if (!url || !key) return null;
		try {
			const base = new URL(url);
			if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
			// Credentials in the configured URL are never used or returned.
			base.username = '';
			base.password = '';
			return { base, key };
		} catch {
			return null;
		}
	}

	function allowed(app, pathname) {
		const prefixes = ALLOWED_PATHS[app] || [];
		return prefixes.some(prefix => pathname === prefix || pathname.startsWith(prefix));
	}

	async function call(app, pathname, params = {}) {
		const target = appConfig(app);
		if (!target) return { configured: false };
		if (!allowed(app, pathname)) return { ok: false, error: 'That read is not available.' };
		const prefix = target.base.pathname.replace(/\/+$/, '');
		const url = new URL(prefix + pathname, target.base.origin);
		for (const [name, value] of Object.entries(params)) {
			if (value === undefined || value === null || value === '') continue;
			url.searchParams.set(name, String(value));
		}
		let response;
		try {
			response = await fetcher(url, {
				method: 'GET',
				headers: { 'X-Api-Key': target.key, Accept: 'application/json' },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT),
				redirect: 'error'
			});
		} catch {
			return { ok: false, error: app + ' is not reachable.' };
		}
		if (!response || typeof response.ok !== 'boolean') {
			return { ok: false, error: app + ' did not return a usable response.' };
		}
		if (!response.ok) {
			try { await response.body?.cancel(); } catch { /* ignore */ }
			// Never echo the upstream body: it can contain URLs or keys.
			return { ok: false, error: app + ' returned HTTP ' + (Number(response.status) || 0) + '.' };
		}
		try {
			return { ok: true, data: await response.json() };
		} catch {
			try { await response.body?.cancel(); } catch { /* ignore */ }
			return { ok: false, error: app + ' returned an unreadable response.' };
		}
	}

	function failed(app, result) {
		return { ok: false, error: result?.error || app + ' could not be read.' };
	}

	function displayDownloadId(value) {
		const text = String(value ?? '');
		if (/^[a-f0-9]{16,64}$/i.test(text)) return text.slice(0, 12);
		return cleanText(text).slice(0, 80);
	}

	async function queue(app, { status } = {}) {
		if (!APPS.has(app)) return invalidApp(app);
		if (!LIBRARY_APPS.has(app)) return libraryOnly(app);
		const filter = token(status, 24).toLowerCase();
		const result = await call(app, '/api/v3/queue', {
			page: 1,
			pageSize: MAX_ROWS,
			[app === 'sonarr' ? 'includeUnknownSeriesItems' : 'includeUnknownMovieItems']: 'true'
		});
		if (result.configured === false) return { configured: false };
		if (!result.ok) return failed(app, result);
		const records = rowsOf(result.data);
		const rows = records.map(row => ({
			id: row?.id ?? null,
			downloadId: displayDownloadId(row?.downloadId),
			title: cleanText(row?.title || ''),
			status: row?.status ? cleanText(row.status) : null,
			trackedDownloadStatus: row?.trackedDownloadStatus ? cleanText(row.trackedDownloadStatus) : null,
			size: amount(row?.size),
			sizeleft: amount(row?.sizeleft),
			timeleft: row?.timeleft ? cleanText(row.timeleft) : null,
			errorMessage: messageOf(row),
			downloadClient: label(row?.downloadClient),
			indexer: label(row?.indexer),
			duplicateRows: 1,
			uniqueSizeBytes: null
		})).filter(row => !filter || String(row.status || '').toLowerCase() === filter);
		const limited = rows.slice(0, MAX_ROWS);
		const groups = new Map();
		for (const row of limited) {
			const key = row.downloadId || ('id:' + row.id);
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
		const totalRecords = Number(result.data?.totalRecords);
		// A status filter is applied after a single page is fetched, so the
		// filtered set is only complete when the page covered the whole queue.
		const unfetched = Number.isFinite(totalRecords) && totalRecords > records.length;
		const hasMore = filter
			? limited.length >= MAX_ROWS || unfetched
			: (Number.isFinite(totalRecords) ? totalRecords > limited.length : limited.length >= MAX_ROWS);
		return {
			rows: limited,
			uniqueSizeBytes,
			duplicateRowCount: limited.length - groups.size,
			hasMore,
			totalRecords: Number.isFinite(totalRecords) ? totalRecords : null,
			uniqueSizeComplete: !hasMore
		};
	}

	async function history(app, { itemId, since, eventType } = {}) {
		if (!APPS.has(app)) return invalidApp(app);
		if (!LIBRARY_APPS.has(app)) return libraryOnly(app);
		const parsed = parseSince(since);
		if (!parsed.ok) return { ok: false, error: 'Use a date, an epoch timestamp, or a duration such as 24h or 7d for since.' };
		const type = token(eventType, 40);
		if (type && !/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(type)) {
			return { ok: false, error: 'Use a plain event type such as grabbed or downloadFolderImported.' };
		}
		let id = null;
		if (itemId !== undefined && itemId !== null && itemId !== '') {
			const number = Number(itemId);
			if (!Number.isFinite(number) || number < 1) return { ok: false, error: 'itemId must be a positive whole number.' };
			id = Math.floor(number);
		}
		const params = {
			page: 1,
			pageSize: HISTORY_ROWS,
			sortKey: 'date',
			sortDirection: 'descending'
		};
		if (id !== null) params[app === 'sonarr' ? 'seriesId' : 'movieId'] = id;
		if (type) params.eventType = type;
		const result = await call(app, '/api/v3/history', params);
		if (result.configured === false) return { configured: false };
		if (!result.ok) return failed(app, result);
		let rows = rowsOf(result.data);
		if (type) rows = rows.filter(row => String(row?.eventType || '').toLowerCase() === type.toLowerCase());
		if (parsed.at !== null) {
			rows = rows.filter(row => {
				const at = Date.parse(row?.date || '');
				return Number.isFinite(at) && at >= parsed.at;
			});
		}
		return {
			rows: rows.slice(0, HISTORY_ROWS).map(row => pick(row, [
				'id', 'eventType', 'sourceTitle', 'date', 'quality', 'language',
				'seriesId', 'movieId', 'episodeId'
			]))
		};
	}

	async function wanted(app, page = 1) {
		if (!APPS.has(app)) return invalidApp(app);
		if (!LIBRARY_APPS.has(app)) return libraryOnly(app);
		const current = integer(page && typeof page === 'object' ? page.page : page, 1, 1, 100);
		const sortKey = app === 'sonarr' ? 'airDateUtc' : 'digitalRelease';
		const result = await call(app, '/api/v3/wanted/missing', {
			page: current,
			pageSize: WANTED_ROWS,
			sortKey,
			sortDirection: 'descending',
			monitored: 'true'
		});
		if (result.configured === false) return { configured: false };
		if (!result.ok) return failed(app, result);
		const keys = app === 'sonarr'
			? ['id', 'title', 'seriesId', 'seasonNumber', 'episodeNumber', 'airDateUtc', 'monitored', 'status', 'hasFile']
			: ['id', 'title', 'movieId', 'year', 'digitalRelease', 'physicalRelease', 'monitored', 'status', 'hasFile'];
		return { rows: rowsOf(result.data).slice(0, WANTED_ROWS).map(row => pick(row, keys)) };
	}

	function healthRows(rows, keys) {
		return rows.slice(0, MAX_ROWS).map(row => pick(row, keys));
	}

	async function indexers() {
		const result = await call('prowlarr', '/api/v1/indexer');
		if (result.configured === false) return { configured: false };
		if (!result.ok) return failed('prowlarr', result);
		return {
			rows: healthRows(rowsOf(result.data), ['id', 'name', 'enable', 'protocol', 'sortName', 'priority'])
		};
	}

	async function bazarrStatus() {
		const result = await call('bazarr', '/api/system/status');
		if (result.configured === false) return { configured: false };
		if (!result.ok) return failed('bazarr', result);
		const data = result.data && typeof result.data === 'object' && 'data' in result.data ? result.data.data : result.data;
		return { status: safeValue(data) };
	}

	async function health(app) {
		if (!APPS.has(app)) return invalidApp(app);
		if (app === 'prowlarr') {
			const list = await indexers();
			if (list.configured === false) return { configured: false };
			if (!list.rows) return { ok: false, error: list.error || 'prowlarr could not be read.' };
			return { checks: [], indexers: list.rows, downloadClient: [] };
		}
		if (app === 'bazarr') {
			const status = await bazarrStatus();
			if (status.configured === false) return { configured: false };
			if (!status.status) return { ok: false, error: status.error || 'bazarr could not be read.' };
			return { checks: [], indexers: [], downloadClient: [], status: status.status };
		}
		if (!LIBRARY_APPS.has(app)) return libraryOnly(app);
		const [checksResult, indexersResult, clientsResult] = await Promise.all([
			call(app, '/api/v3/health'),
			call(app, '/api/v3/indexer'),
			call(app, '/api/v3/downloadclient')
		]);
		if (checksResult.configured === false) return { configured: false };
		if (!checksResult.ok) return failed(app, checksResult);
		return {
			checks: healthRows(rowsOf(checksResult.data), ['source', 'type', 'message']),
			indexers: indexersResult.ok ? healthRows(rowsOf(indexersResult.data), ['id', 'name', 'enable', 'protocol', 'sortName', 'priority']) : [],
			downloadClient: clientsResult.ok ? healthRows(rowsOf(clientsResult.data), ['id', 'name', 'enable', 'protocol', 'priority', 'implementation']) : []
		};
	}

	return { queue, history, wanted, health, indexers, status: bazarrStatus };
}
