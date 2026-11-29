import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createDispatcharr,
	DISPATCHARR_ROUTES as ROUTES,
	DISPATCHARR_TOOL_NAMES
} from '../agent-dispatcharr.mjs';

const SECRET = 'sk-live-do-not-leak';
const URL_SECRET = 'http://provider.example/private?token=' + SECRET;

function makeAdapter({ routes = {}, config = () => ({ key: 'fixture-key' }), query } = {}) {
	const calls = [];
	const read = query || (async route => {
		calls.push(route);
		const value = routes[route];
		if (value instanceof Error) throw value;
		return value ?? { count: 0, results: [] };
	});
	return { adapter: createDispatcharr({ config, query: read }), calls };
}

function sample() {
	return {
		accounts: [
			{ id: 1, name: 'Primary', is_active: true, status: 'active', max_streams: 4, priority: 1, url: URL_SECRET, key: SECRET },
			{ id: 2, name: 'Backup', is_active: false, status: 'disabled', max_streams: 1, priority: 2, password: SECRET }
		],
		streams: [
			{ id: 10, name: 'BBC One', tvg_id: 'bbc1', channel_group: 5, group_title: 'UK', m3u_account: 1, is_stale: false, url: URL_SECRET },
			{ id: 11, name: 'BBC One Backup', tvg_id: 'bbc1', channel_group: 5, group_title: 'UK', m3u_account: 1, is_stale: true, stream_url: URL_SECRET },
			{ id: 12, name: 'ITV One', tvg_id: 'itv1', channel_group: 6, group_title: 'UK', m3u_account: 2, is_stale: false, url: URL_SECRET }
		],
		channels: [
			{ id: 100, channel_number: 1, name: 'BBC One', tvg_id: 'bbc1', epg_data_id: 900, hidden_from_output: false, streams: [10, 11], channel_group: 5 },
			{ id: 101, channel_number: 2, name: 'ITV One', tvg_id: 'itv1', epg_data_id: null, hidden_from_output: true, streams: [], channel_group: 6 }
		],
		epg: [
			{ id: 900, tvg_id: 'bbc1', name: 'BBC One', icon_url: URL_SECRET, epg_source: 1, last_end: '2026-11-28T23:00:00Z' }
		]
	};
}

function dataFor(fixture) {
	return {
		[ROUTES.accounts]: { count: fixture.accounts.length, results: fixture.accounts },
		[ROUTES.channels]: { count: fixture.channels.length, results: fixture.channels },
		[ROUTES.streams]: { count: fixture.streams.length, results: fixture.streams },
		[ROUTES.epg]: { count: fixture.epg.length, results: fixture.epg }
	};
}

test('missing credentials return configured:false for every method without reading', async () => {
	const configs = [
		() => ({}),
		() => ({ host: '127.0.0.1', port: 5432, database: 'dispatcharr', user: 'tellybox_ro', password: SECRET }),
		() => ({ key: '   ', refresh: '' }),
		() => null
	];
	for (const config of configs) {
		const calls = [];
		const { adapter } = makeAdapter({ config, query: async route => { calls.push(route); return []; } });
		for (const name of DISPATCHARR_TOOL_NAMES) {
			assert.deepEqual(await adapter[name](), { configured: false }, name);
		}
		assert.deepEqual(calls, [], 'missing credentials never reach the query');
	}
});

test('accounts uses the Dispatcharr M3U account route', () => {
	// Dispatcharr serves the SPA (HTML 200) for the old /api/accounts/accounts/
	// shape; the real source-account list is /api/m3u/accounts/.
	assert.equal(ROUTES.accounts, '/api/m3u/accounts/?page_size=200');
});

test('accounts maps safe fields and counts streams/stale by account', async () => {
	const { adapter, calls } = makeAdapter({ routes: dataFor(sample()) });
	const rows = await adapter.accounts();
	assert.equal(rows.length, 2);
	assert.deepEqual(rows[0], {
		id: 1, name: 'Primary', is_active: true, status: 'active',
		max_streams: 4, priority: 1, streams: 2, stale: 1
	});
	assert.deepEqual(rows[1], {
		id: 2, name: 'Backup', is_active: false, status: 'disabled',
		max_streams: 1, priority: 2, streams: 1, stale: 0
	});
	assert.deepEqual(calls, [ROUTES.accounts, ROUTES.streams]);
	const serialized = JSON.stringify(rows);
	assert.equal(serialized.includes(SECRET), false);
	assert.equal(serialized.includes('provider.example'), false);
	for (const row of rows) {
		assert.equal('url' in row, false);
		assert.equal('key' in row, false);
		assert.equal('password' in row, false);
	}
});

test('channels projects counts and accounts, filters, and pages', async () => {
	const { adapter } = makeAdapter({ routes: dataFor(sample()) });
	const result = await adapter.channels();
	assert.deepEqual(Object.keys(result).sort(), ['cursor', 'rows']);
	assert.equal(result.rows.length, 2);
	assert.deepEqual(result.rows[0], {
		id: 100, number: 1, name: 'BBC One', tvg_id: 'bbc1', epg_id: 900,
		hidden: false, links: 2, accounts: [1]
	});
	assert.deepEqual(result.rows[1], {
		id: 101, number: 2, name: 'ITV One', tvg_id: 'itv1', epg_id: null,
		hidden: true, links: 0, accounts: []
	});
	assert.equal(result.cursor, null);

	const byGroup = await adapter.channels({ group: 'uk' });
	assert.equal(byGroup.rows.length, 2);
	const byOtherGroup = await adapter.channels({ group: 'sport' });
	assert.equal(byOtherGroup.rows.length, 0);
	const byName = await adapter.channels({ q: 'itv' });
	assert.equal(byName.rows.length, 1);
	assert.equal(byName.rows[0].id, 101);
	assert.deepEqual(await adapter.channels({ page: 2 }), { rows: [], cursor: null });
	assert.equal(JSON.stringify(result).includes(SECRET), false);
	assert.equal(JSON.stringify(result).includes('"url"'), false);
});

test('channel returns ordered links and fails closed when missing', async () => {
	const { adapter } = makeAdapter({ routes: dataFor(sample()) });
	const detail = await adapter.channel(100);
	assert.deepEqual(detail, {
		id: 100, number: 1, name: 'BBC One', tvg_id: 'bbc1', epg_id: 900,
		links: [
			{ order: 1, stream_id: 10, account_id: 1, name: 'BBC One', tvg_id: 'bbc1', stale: false },
			{ order: 2, stream_id: 11, account_id: 1, name: 'BBC One Backup', tvg_id: 'bbc1', stale: true }
		]
	});
	assert.equal(JSON.stringify(detail).includes(SECRET), false);
	assert.equal(JSON.stringify(detail).includes('provider.example'), false);

	const byUuid = await adapter.channel('100');
	assert.equal(byUuid.id, 100);
	const missing = await adapter.channel(999);
	assert.equal(missing.configured, true);
	assert.equal(missing.available, false);
	assert.equal(missing.reason, 'Channel not found.');
	const empty = await adapter.channel('');
	assert.equal(empty.available, false);
});

test('streams filters by account, stale and text without a URL column', async () => {
	const { adapter } = makeAdapter({ routes: dataFor(sample()) });
	const all = await adapter.streams();
	assert.equal(all.rows.length, 3);
	assert.deepEqual(all.rows[0], { id: 10, name: 'BBC One', tvg_id: 'bbc1', group: 'UK', stale: false });

	const byAccount = await adapter.streams({ account: 2 });
	assert.equal(byAccount.rows.length, 1);
	assert.equal(byAccount.rows[0].id, 12);
	const stale = await adapter.streams({ stale: true });
	assert.equal(stale.rows.length, 1);
	assert.equal(stale.rows[0].id, 11);
	const fresh = await adapter.streams({ stale: false });
	assert.equal(fresh.rows.length, 2);
	const byName = await adapter.streams({ q: 'backup' });
	assert.equal(byName.rows.length, 1);
	assert.equal(byName.rows[0].id, 11);
	assert.deepEqual(await adapter.streams({ page: 2 }), { rows: [], cursor: null });
	assert.equal(JSON.stringify(all).includes(SECRET), false);
	assert.equal(JSON.stringify(all).includes('"url"'), false);
});

test('epg returns mapping state, gaps and last end from the fixed route', async () => {
	const { adapter } = makeAdapter({ routes: dataFor(sample()) });
	const result = await adapter.epg();
	assert.deepEqual(Object.keys(result).sort(), ['cursor', 'rows']);
	assert.equal(result.rows.length, 2);
	assert.deepEqual(result.rows[0], {
		channel: 100, tvg_id: 'bbc1', epg_id: 900, gap: false,
		lastEnd: '2026-11-28T23:00:00.000Z'
	});
	assert.deepEqual(result.rows[1], {
		channel: 101, tvg_id: 'itv1', epg_id: null, gap: true, lastEnd: null
	});
	const byId = await adapter.epg({ channel: 101 });
	assert.equal(byId.rows.length, 1);
	assert.equal(byId.rows[0].channel, 101);
	const byTvg = await adapter.epg({ channel: 'bbc1' });
	assert.equal(byTvg.rows.length, 1);
	assert.equal(byTvg.rows[0].channel, 100);
});

test('epg derives last end and gaps from programme-shaped rows and a date', async () => {
	const channels = [
		{ id: 100, channel_number: 1, name: 'BBC One', tvg_id: 'bbc1', epg_data_id: 900, streams: [10], hidden_from_output: false }
	];
	const epg = [
		{ id: 1, tvg_id: 'bbc1', start_time: '2026-11-28T20:00:00Z', end_time: '2026-11-28T21:00:00Z' },
		{ id: 2, tvg_id: 'bbc1', start_time: '2026-11-29T20:00:00Z', end_time: '2026-11-29T21:00:00Z' }
	];
	const { adapter } = makeAdapter({ routes: {
		[ROUTES.channels]: { results: channels },
		[ROUTES.epg]: { results: epg }
	} });
	const today = await adapter.epg({ date: '2026-11-28' });
	assert.deepEqual(today.rows, [{
		channel: 100, tvg_id: 'bbc1', epg_id: 900, gap: false,
		lastEnd: '2026-11-28T21:00:00.000Z'
	}]);
	const empty = await adapter.epg({ date: '2026-11-30' });
	assert.deepEqual(empty.rows, [{
		channel: 100, tvg_id: 'bbc1', epg_id: 900, gap: true, lastEnd: null
	}]);
});

test('health summarises accounts, zero links, stale streams and EPG gaps', async () => {
	const fixture = sample();
	// One EPG row that no channel references is a mapping gap too.
	fixture.epg.push({ id: 901, tvg_id: 'orphan', name: 'Orphan' });
	const { adapter } = makeAdapter({ routes: dataFor(fixture) });
	const result = await adapter.health();
	assert.equal(result.accounts.length, 2);
	assert.deepEqual(result.accounts[0], {
		id: 1, name: 'Primary', is_active: true, status: 'active',
		max_streams: 4, priority: 1, streams: 2, stale: 1
	});
	assert.equal(result.zeroLinkChannels, 1);
	assert.equal(result.staleStreams, 1);
	assert.equal(result.epgGaps, 2);
	assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('health keeps other sections when one Dispatcharr route fails', async () => {
	const fixture = sample();
	const routes = dataFor(fixture);
	const { adapter } = makeAdapter({ query: async route => {
		if (route === ROUTES.accounts) throw Object.assign(new Error('upstream failed'), { status: 503 });
		return routes[route];
	} });
	const result = await adapter.health();
	assert.equal(result.accounts, null);
	assert.deepEqual(result.unavailable, ['accounts']);
	assert.equal(result.zeroLinkChannels, 1);
	assert.equal(result.staleStreams, 1);
	assert.equal(typeof result.epgGaps, 'number');
});

test('row caps hold at 200 across every list method', async () => {
	const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));
	const routes = {
		[ROUTES.accounts]: { results: many(250, i => ({ id: i + 1, name: 'A' + i, is_active: true, status: 'active', max_streams: 1, priority: 0 })) },
		[ROUTES.channels]: { results: many(250, i => ({ id: i + 1, channel_number: i + 1, name: 'C' + i, tvg_id: 't' + i, epg_data_id: null, streams: [], hidden_from_output: false, channel_group: 1 })) },
		[ROUTES.streams]: { results: many(250, i => ({ id: i + 1, name: 'S' + i, tvg_id: 't' + i, m3u_account: 1, is_stale: false, channel_group: 1 })) },
		[ROUTES.epg]: { results: many(250, i => ({ id: i + 1, tvg_id: 't' + i, name: 'E' + i })) }
	};
	const { adapter } = makeAdapter({ routes });
	assert.equal((await adapter.accounts()).length, 200);
	assert.equal((await adapter.channels()).rows.length, 200);
	assert.equal((await adapter.streams()).rows.length, 200);
	assert.equal((await adapter.epg()).rows.length, 200);
	const health = await adapter.health();
	assert.equal(health.accounts.length, 200);
	assert.equal(health.zeroLinkChannels, 200);
});

test('malformed payloads return configured:true, available:false instead of invented rows', async () => {
	const calls = [
		['accounts', []],
		['channels', []],
		['channel', [100]],
		['streams', []],
		['epg', []],
		['health', []]
	];
	for (const [name, args] of calls) {
		for (const payload of ['not-json', 42, null, { unexpected: true }]) {
			const { adapter } = makeAdapter({ query: async () => payload });
			const result = await adapter[name](...args);
			assert.equal(result.configured, true, name);
			assert.equal(result.available, false, name);
			assert.equal(typeof result.reason, 'string');
			assert.ok(result.reason.length > 0);
		}
	}
});

test('query failures stay generic and never echo a URL or credential', async () => {
	const upstream = Object.assign(new Error('failed at ' + URL_SECRET), { status: 503 });
	const { adapter } = makeAdapter({ query: async () => { throw upstream; } });
	const result = await adapter.channels();
	assert.deepEqual(result, {
		configured: true,
		available: false,
		reason: 'Dispatcharr returned HTTP 503.'
	});
	assert.equal(JSON.stringify(result).includes(SECRET), false);
	assert.equal(JSON.stringify(result).includes('provider.example'), false);

	const denied = makeAdapter({ query: async () => { throw Object.assign(new Error(SECRET), { status: 401 }); } }).adapter;
	assert.deepEqual(await denied.accounts(), {
		configured: true,
		available: false,
		reason: 'Dispatcharr did not accept the saved credentials.'
	});
});

test('only the four frozen routes are ever requested', async () => {
	const { adapter, calls } = makeAdapter({ routes: dataFor(sample()) });
	await adapter.accounts();
	await adapter.channels({ q: '../../etc/passwd', group: 'UK', page: 1 });
	await adapter.channel(100);
	await adapter.streams({ account: 1, q: 'bbc' });
	await adapter.epg({ channel: 'bbc1', date: '2026-11-28' });
	await adapter.health();
	const allowed = new Set(Object.values(ROUTES));
	assert.ok(calls.length > 0);
	for (const route of calls) assert.equal(allowed.has(route), true, route);
	assert.equal(new Set(calls).size <= allowed.size, true);
});

test('no result anywhere contains a URL, key, password or token field', async () => {
	const fixture = sample();
	const { adapter } = makeAdapter({ config: () => ({ key: SECRET, refresh: SECRET }), routes: dataFor(fixture) });
	const results = [
		await adapter.accounts(),
		await adapter.channels(),
		await adapter.channel(100),
		await adapter.streams(),
		await adapter.epg(),
		await adapter.health()
	];
	const serialized = JSON.stringify(results);
	assert.equal(serialized.includes(SECRET), false);
	assert.equal(serialized.includes('provider.example'), false);
	for (const field of ['"url"', 'stream_url', 'api_key', '"key"', '"password"', 'access_token']) {
		assert.equal(serialized.includes(field), false, field);
	}
});
