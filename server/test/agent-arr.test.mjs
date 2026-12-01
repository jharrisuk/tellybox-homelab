import test from 'node:test';
import assert from 'node:assert/strict';
import { createArr } from '../agent-arr.mjs';

const KEYS = {
	sonarr: 'sonarr-secret-key',
	radarr: 'radarr-secret-key',
	prowlarr: 'prowlarr-secret-key',
	bazarr: 'bazarr-secret-key'
};

function configured(overrides = {}) {
	return {
		sonarr: { url: 'http://sonarr.test:8989', key: KEYS.sonarr },
		radarr: { url: 'http://radarr.test:7878', key: KEYS.radarr },
		prowlarr: { url: 'http://prowlarr.test:9696', key: KEYS.prowlarr },
		bazarr: { url: 'http://bazarr.test:6767', key: KEYS.bazarr },
		...overrides
	};
}

function makeFetcher(routes = {}) {
	const calls = [];
	async function fetcher(url, options = {}) {
		const parsed = new URL(String(url));
		const host = parsed.hostname;
		const route = routes[host]?.[parsed.pathname];
		calls.push({ url: parsed, host, path: parsed.pathname, key: options.headers?.['X-Api-Key'], signal: options.signal });
		if (!route) return new Response('not found', { status: 404 });
		if (route instanceof Error) throw route;
		if (typeof route === 'function') return route(parsed, options);
		if (route.status && route.status >= 400) {
			return new Response(route.body ?? 'upstream error', { status: route.status });
		}
		return new Response(JSON.stringify(route.body ?? route), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		});
	}
	return { fetcher, calls };
}

function queueRow(index, overrides = {}) {
	return {
		id: index,
		title: 'Fixture Show S01E' + String(index).padStart(2, '0'),
		status: index % 2 === 0 ? 'downloading' : 'queued',
		trackedDownloadStatus: 'ok',
		size: 2_000 + index,
		sizeleft: 1_000 + index,
		timeleft: '00:04:12',
		errorMessage: null,
		downloadClient: 'qBittorrent',
		indexer: 'Fixture Indexer',
		downloadUrl: 'http://tracker.test/download/' + index + '?passkey=abc123',
		magnetUrl: 'magnet:?xt=urn:btih:' + 'a'.repeat(40),
		infoHash: 'b'.repeat(40),
		url: 'http://sonarr.test/secret',
		key: KEYS.sonarr,
		apiKey: KEYS.sonarr,
		fields: [{ name: 'apiKey', value: KEYS.sonarr }],
		...overrides
	};
}

function eventRow(index, overrides = {}) {
	return {
		id: index,
		eventType: index % 2 === 0 ? 'grabbed' : 'downloadFolderImported',
		sourceTitle: 'Fixture.Show.S01E' + String(index).padStart(2, '0'),
		date: new Date(Date.UTC(2026, 10, 30 - index)).toISOString(),
		quality: { quality: { id: 1, name: 'HDTV-1080p' }, revision: { version: 1, real: 0 } },
		language: { id: 1, name: 'English' },
		seriesId: 7,
		movieId: 8,
		episodeId: 100 + index,
		data: {
			downloadUrl: 'http://tracker.test/announce?passkey=abc123',
			infoHash: 'c'.repeat(40),
			fields: [{ name: 'key', value: KEYS.sonarr }]
		},
		...overrides
	};
}

function assertNoLeak(value) {
	const text = JSON.stringify(value);
	for (const secret of Object.values(KEYS)) assert.equal(text.includes(secret), false, 'leaked key ' + secret);
	assert.equal(/https?:\/\//i.test(text), false, 'leaked URL: ' + text);
	assert.equal(/\bmagnet:/i.test(text), false, 'leaked magnet');
	assert.equal(/\bannounce\b/i.test(text), false, 'leaked announce string');
	assert.equal(/downloadUrl|magnetUrl|infoHash|apiKey|"fields"|"url"|"key"/i.test(text), false, 'leaked field name: ' + text);
}

test('missing config returns configured:false without making a request', async () => {
	const calls = [];
	const fetcher = async () => { calls.push('called'); throw new Error('should not be called'); };
	const arr = createArr({ config: () => ({}), fetcher });
	assert.deepEqual(await arr.queue('sonarr'), { configured: false });
	assert.deepEqual(await arr.history('radarr'), { configured: false });
	assert.deepEqual(await arr.wanted('sonarr', 1), { configured: false });
	assert.deepEqual(await arr.health('radarr'), { configured: false });
	assert.deepEqual(await arr.indexers(), { configured: false });
	assert.deepEqual(await arr.status(), { configured: false });

	const partial = createArr({ config: () => ({ sonarr: { url: 'http://sonarr.test' } }), fetcher });
	assert.deepEqual(await partial.queue('sonarr'), { configured: false });
	const throwing = createArr({ config: () => { throw new Error('bad file'); }, fetcher });
	assert.deepEqual(await throwing.queue('sonarr'), { configured: false });
	assert.deepEqual(calls, []);
});

test('queue returns the frozen row shape, filters status, caps at 100 and strips URLs and keys', async () => {
	const records = Array.from({ length: 120 }, (_, index) => queueRow(index));
	const { fetcher, calls } = makeFetcher({ 'sonarr.test': { '/api/v3/queue': { totalRecords: 120, records } } });
	const arr = createArr({ config: () => configured(), fetcher });

	const result = await arr.queue('sonarr');
	assert.equal(result.rows.length, 100);
	assert.equal(result.hasMore, true);
	assert.equal(result.uniqueSizeComplete, false);
	assert.deepEqual(Object.keys(result.rows[0]).sort(), [
		'downloadClient', 'downloadId', 'duplicateRows', 'errorMessage', 'id', 'indexer', 'size', 'sizeleft',
		'status', 'timeleft', 'title', 'trackedDownloadStatus', 'uniqueSizeBytes'
	]);
	assert.equal(result.rows[0].id, 0);
	assert.equal(result.rows[0].title, 'Fixture Show S01E00');
	assert.equal(result.rows[0].status, 'downloading');
	assert.equal(result.rows[0].trackedDownloadStatus, 'ok');
	assert.equal(result.rows[0].size, 2000);
	assert.equal(result.rows[0].sizeleft, 1000);
	assert.equal(result.rows[0].timeleft, '00:04:12');
	assert.equal(result.rows[0].downloadClient, 'qBittorrent');
	assert.equal(result.rows[0].indexer, 'Fixture Indexer');
	assertNoLeak(result);

	const downloading = await arr.queue('sonarr', { status: 'downloading' });
	assert.equal(downloading.rows.length, 60);
	// totalRecords is 120, but only 60 rows match the filter: the filtered set is
	// complete, so the upstream unfiltered total must not mark it partial.
	assert.equal(downloading.hasMore, false);
	assert.equal(downloading.uniqueSizeComplete, true);
	assert.equal(downloading.rows.every(row => row.status === 'downloading'), true);

	const failed = await arr.queue('sonarr', { status: 'failed' });
	assert.equal(failed.rows.length, 0);
	assert.equal(failed.hasMore, false);
	assert.equal(failed.uniqueSizeComplete, true);

	assert.equal(calls[0].host, 'sonarr.test');
	assert.equal(calls[0].path, '/api/v3/queue');
	assert.equal(calls[0].url.searchParams.get('pageSize'), '100');
	assert.equal(calls[0].url.searchParams.get('includeUnknownSeriesItems'), 'true');
	assert.equal(calls[0].key, KEYS.sonarr);
	assert.ok(calls[0].signal);
});

test('a filtered queue is partial when upstream has more pages than were read', async () => {
	// Page 1 has 100 rows but the queue holds 500; only two match the filter.
	const records = Array.from({ length: 100 }, (_, index) => queueRow(index, {
		status: index < 2 ? 'failed' : 'downloading'
	}));
	const { fetcher } = makeFetcher({ 'sonarr.test': { '/api/v3/queue': { totalRecords: 500, records } } });
	const arr = createArr({ config: () => configured(), fetcher });

	const failed = await arr.queue('sonarr', { status: 'failed' });
	assert.equal(failed.rows.length, 2);
	assert.equal(failed.hasMore, true);
	assert.equal(failed.uniqueSizeComplete, false);

	const all = await arr.queue('sonarr');
	assert.equal(all.rows.length, 100);
	assert.equal(all.hasMore, true);
	assert.equal(all.uniqueSizeComplete, false);
});

test('queue dedupes stale rows by downloadId and reports one unique size', async () => {
	const records = Array.from({ length: 11 }, (_, index) => queueRow(index, {
		downloadId: 'a'.repeat(40), size: 27_000_000_000, status: 'failed'
	}));
	const { fetcher } = makeFetcher({ 'sonarr.test': { '/api/v3/queue': { records } } });
	const arr = createArr({ config: () => configured(), fetcher });
	const result = await arr.queue('sonarr');
	assert.equal(result.rows.length, 11);
	assert.equal(result.rows[0].downloadId, 'aaaaaaaaaaaa');
	assert.equal(result.rows.every(row => row.duplicateRows === 11), true);
	assert.equal(result.rows[0].uniqueSizeBytes, 27_000_000_000);
	assert.equal(result.rows.slice(1).every(row => row.uniqueSizeBytes === 0), true);
	assert.equal(result.uniqueSizeBytes, 27_000_000_000);
	assert.equal(result.duplicateRowCount, 10);
	assert.equal(result.hasMore, false);
	assert.equal(result.uniqueSizeComplete, true);
	assert.equal(result.rows.reduce((sum, row) => sum + row.uniqueSizeBytes, 0), 27_000_000_000);
	assertNoLeak(result);
});

test('queue uses the Radarr unknown-item flag and sanitises error messages', async () => {
	const records = [queueRow(1, {
		status: 'failed',
		errorMessage: 'Import failed: http://tracker.test/announce?passkey=abc123 key=' + KEYS.radarr + ' infoHash=' + 'd'.repeat(40)
	})];
	const { fetcher, calls } = makeFetcher({ 'radarr.test': { '/api/v3/queue': { records } } });
	const arr = createArr({ config: () => configured(), fetcher });
	const result = await arr.queue('radarr');
	assert.equal(result.rows.length, 1);
	assert.equal(result.rows[0].status, 'failed');
	assert.match(result.rows[0].errorMessage, /\[redacted\]/);
	assertNoLeak(result);
	assert.equal(calls[0].url.searchParams.get('includeUnknownMovieItems'), 'true');
});

test('history returns at most 50 events and applies itemId, since and eventType', async () => {
	const records = Array.from({ length: 60 }, (_, index) => eventRow(index));
	const { fetcher, calls } = makeFetcher({ 'sonarr.test': { '/api/v3/history': { records } } });
	const arr = createArr({ config: () => configured(), fetcher });

	const all = await arr.history('sonarr');
	assert.equal(all.rows.length, 50);
	assert.deepEqual(Object.keys(all.rows[0]).sort(), [
		'date', 'episodeId', 'eventType', 'id', 'language', 'movieId', 'quality', 'seriesId', 'sourceTitle'
	]);
	assertNoLeak(all);

	const grabbed = await arr.history('sonarr', { eventType: 'grabbed' });
	assert.equal(grabbed.rows.length, 30);
	assert.equal(grabbed.rows.every(row => row.eventType === 'grabbed'), true);
	assert.equal(calls[1].url.searchParams.get('eventType'), 'grabbed');

	const one = await arr.history('sonarr', { itemId: 7 });
	assert.equal(calls[2].url.searchParams.get('seriesId'), '7');
	assert.equal(one.rows.length, 50);

	const recent = await arr.history('sonarr', { since: '2026-11-20' });
	assert.equal(recent.rows.length, 11);
	assert.equal(recent.rows.every(row => Date.parse(row.date) >= Date.parse('2026-11-20')), true);

	const invalidDate = await arr.history('sonarr', { since: 'not-a-date' });
	assert.equal(invalidDate.ok, false);
	const invalidType = await arr.history('sonarr', { eventType: 'grabbed; DROP TABLE' });
	assert.equal(invalidType.ok, false);
});

test('history uses movieId for Radarr and caps rows', async () => {
	const records = Array.from({ length: 70 }, (_, index) => eventRow(index, { movieId: 42 }));
	const { fetcher, calls } = makeFetcher({ 'radarr.test': { '/api/v3/history': { records } } });
	const arr = createArr({ config: () => configured(), fetcher });
	const result = await arr.history('radarr', { itemId: 42 });
	assert.equal(result.rows.length, 50);
	assert.equal(calls[0].url.searchParams.get('movieId'), '42');
	assert.equal(calls[0].url.searchParams.get('pageSize'), '50');
	assertNoLeak(result);
});

test('wanted returns at most 50 rows and uses the app-specific sort', async () => {
	const sonarrRows = Array.from({ length: 70 }, (_, index) => ({
		id: index, title: 'Missing Episode ' + index, seriesId: 1, seasonNumber: 1,
		episodeNumber: index + 1, airDateUtc: '2026-11-01T00:00:00Z', monitored: true,
		status: 'missing', hasFile: false, url: 'http://sonarr.test/secret',
		fields: [{ name: 'key', value: KEYS.sonarr }]
	}));
	const radarrRows = Array.from({ length: 70 }, (_, index) => ({
		id: index, title: 'Missing Film ' + index, movieId: 2, year: 2020,
		digitalRelease: '2026-11-01T00:00:00Z', monitored: true, status: 'missing',
		hasFile: false, downloadUrl: 'http://tracker.test/download', infoHash: 'e'.repeat(40)
	}));
	const { fetcher, calls } = makeFetcher({
		'sonarr.test': { '/api/v3/wanted/missing': { records: sonarrRows } },
		'radarr.test': { '/api/v3/wanted/missing': { records: radarrRows } }
	});
	const arr = createArr({ config: () => configured(), fetcher });

	const sonarr = await arr.wanted('sonarr', 2);
	assert.equal(sonarr.rows.length, 50);
	assert.equal(calls[0].url.searchParams.get('page'), '2');
	assert.equal(calls[0].url.searchParams.get('pageSize'), '50');
	assert.equal(calls[0].url.searchParams.get('sortKey'), 'airDateUtc');
	assert.equal(calls[0].url.searchParams.get('monitored'), 'true');
	assertNoLeak(sonarr);

	const radarr = await arr.wanted('radarr', 1);
	assert.equal(radarr.rows.length, 50);
	assert.equal(calls[1].url.searchParams.get('sortKey'), 'digitalRelease');
	assertNoLeak(radarr);
});

test('health returns checks, indexers and download clients without credentials', async () => {
	const routes = {
		'sonarr.test': {
			'/api/v3/health': [
				{ source: 'Indexer', type: 'warning', message: 'Indexer failed at http://indexer.test/announce?passkey=abc', wikiUrl: 'http://wiki.test/health' },
				{ source: 'DownloadClient', type: 'error', message: 'Client rejected key=' + KEYS.sonarr }
			],
			'/api/v3/indexer': [
				{ id: 1, name: 'Fixture Indexer', enable: true, protocol: 'torrent', sortName: 'fixture', priority: 1, url: 'http://indexer.test', apiKey: KEYS.sonarr, fields: [{ name: 'apiKey', value: KEYS.sonarr }] }
			],
			'/api/v3/downloadclient': [
				{ id: 2, name: 'qBittorrent', enable: true, protocol: 'torrent', priority: 1, implementation: 'QBittorrent', fields: [{ name: 'password', value: 'hunter2' }], url: 'http://qb.test' }
			]
		}
	};
	const { fetcher, calls } = makeFetcher(routes);
	const arr = createArr({ config: () => configured(), fetcher });
	const result = await arr.health('sonarr');
	assert.deepEqual(Object.keys(result).sort(), ['checks', 'downloadClient', 'indexers']);
	assert.equal(result.checks.length, 2);
	assert.equal(result.indexers.length, 1);
	assert.equal(result.indexers[0].name, 'Fixture Indexer');
	assert.equal(result.downloadClient.length, 1);
	assert.equal(result.downloadClient[0].name, 'qBittorrent');
	assertNoLeak(result);
	assert.deepEqual(calls.map(call => call.path).sort(), [
		'/api/v3/downloadclient', '/api/v3/health', '/api/v3/indexer'
	]);
});

test('health degrades when indexer or download-client reads fail, but fails when health fails', async () => {
	const health = [{ source: 'Indexer', type: 'warning', message: 'Fixture warning' }];
	const routes = {
		'sonarr.test': {
			'/api/v3/health': health,
			'/api/v3/indexer': { status: 500, body: 'upstream secret ' + KEYS.sonarr },
			'/api/v3/downloadclient': new Error('network down')
		}
	};
	const { fetcher } = makeFetcher(routes);
	const arr = createArr({ config: () => configured(), fetcher });
	const partial = await arr.health('sonarr');
	assert.equal(partial.checks.length, 1);
	assert.deepEqual(partial.indexers, []);
	assert.deepEqual(partial.downloadClient, []);

	const failing = makeFetcher({ 'sonarr.test': { '/api/v3/health': { status: 500, body: 'raw body with ' + KEYS.sonarr } } });
	const broken = createArr({ config: () => configured(), fetcher: failing.fetcher });
	const result = await broken.health('sonarr');
	assert.equal(result.ok, false);
	assert.equal(result.error, 'sonarr returned HTTP 500.');
	assertNoLeak(result);

	const offline = createArr({ config: () => configured(), fetcher: async () => { throw new Error('offline'); } });
	const unreachable = await offline.health('sonarr');
	assert.equal(unreachable.ok, false);
	assert.equal(unreachable.error, 'sonarr is not reachable.');
});

test('Prowlarr only exposes a sanitised indexer list, capped at 100', async () => {
	const rows = Array.from({ length: 120 }, (_, index) => ({
		id: index, name: 'Indexer ' + index, enable: true, protocol: 'usenet',
		sortName: 'indexer-' + index, priority: 10,
		url: 'http://prowlarr.test/secret', key: KEYS.prowlarr,
		apiKey: KEYS.prowlarr, fields: [{ name: 'apiKey', value: KEYS.prowlarr }]
	}));
	const { fetcher, calls } = makeFetcher({ 'prowlarr.test': { '/api/v1/indexer': rows } });
	const arr = createArr({ config: () => configured(), fetcher });

	const result = await arr.health('prowlarr');
	assert.deepEqual(Object.keys(result).sort(), ['checks', 'downloadClient', 'indexers']);
	assert.equal(result.indexers.length, 100);
	assert.equal(result.checks.length, 0);
	assert.equal(result.downloadClient.length, 0);
	assertNoLeak(result);
	assert.equal(calls[0].path, '/api/v1/indexer');

	const direct = await arr.indexers();
	assert.equal(direct.rows.length, 100);
	assertNoLeak(direct);
});

test('Bazarr only exposes read-only status without keys or URLs', async () => {
	const status = {
		data: {
			bazarr_version: '1.5.0',
			operating_system: 'Linux',
			url: 'http://bazarr.test',
			key: KEYS.bazarr,
			apiKey: KEYS.bazarr,
			fields: [{ name: 'apiKey', value: KEYS.bazarr }],
			password: 'hunter2',
			token: KEYS.bazarr
		}
	};
	const { fetcher, calls } = makeFetcher({ 'bazarr.test': { '/api/system/status': status } });
	const arr = createArr({ config: () => configured(), fetcher });

	const result = await arr.health('bazarr');
	assert.deepEqual(Object.keys(result).sort(), ['checks', 'downloadClient', 'indexers', 'status']);
	assert.equal(result.status.bazarr_version, '1.5.0');
	assert.equal(result.status.operating_system, 'Linux');
	assertNoLeak(result);
	assert.equal(calls[0].path, '/api/system/status');

	const direct = await arr.status();
	assert.equal(direct.status.bazarr_version, '1.5.0');
	assertNoLeak(direct);
});

test('app allowlist rejects unknown apps and library reads on Prowlarr or Bazarr', async () => {
	const { fetcher, calls } = makeFetcher();
	const arr = createArr({ config: () => configured(), fetcher });

	for (const result of [
		await arr.queue('lidarr'),
		await arr.queue('prowlarr'),
		await arr.history('bazarr'),
		await arr.wanted('prowlarr', 1),
		await arr.health('lidarr')
	]) assert.equal(result.ok, false);

	assert.deepEqual(calls, []);
});
