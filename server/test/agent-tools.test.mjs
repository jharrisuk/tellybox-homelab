import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentTools } from '../agent-tools.mjs';
import { installAgentMcp, privatePeer } from '../agent-mcp.mjs';

function fixture(t, overrides = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-tools-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'test-key' }));
	writeFileSync(path.join(directory, 'apps.json'), JSON.stringify({
		admin: { id: 'a1', status: 'approved', role: 'admin', expires: Date.now() + 86400000 },
		pending: { id: 'a2', status: 'pending', role: 'viewer', expires: Date.now() + 86400000 },
		revoked: { id: 'a3', status: 'revoked', role: 'viewer', expires: Date.now() + 86400000 },
		expired: { id: 'a4', status: 'approved', role: 'viewer', expires: Date.now() - 1000 }
	}));
	const calls = [];
	const tools = createAgentTools({
		version: '0.26.91',
		authDirectory: directory,
		jelly: async route => {
			calls.push(['jelly', route]);
			if (route === '/Users') return [
				{ Policy: { IsAdministrator: true, IsDisabled: false } },
				{ Policy: { IsAdministrator: false, IsDisabled: true } },
				{ Policy: { IsAdministrator: false, IsDisabled: false } }
			];
			if (route.startsWith('/Items?')) return { Items: [
				{ Id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', Name: 'Fixture Film', Type: 'Movie', ProductionYear: 2024, Path: '/media/film.mkv', ProviderIds: { Tmdb: '1' } }
			] };
			if (route.startsWith('/Items/')) return { Id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', Name: 'Fixture Film', Type: 'Movie', Path: '/media/film.mkv' };
			return { ServerName: 'fixture' };
		},
		seerr: { requests: async page => ({ page, pages: 1, items: [
			{ id: 1, title: 'Requested Film', type: 'movie', statusLabel: 'Requested', createdAt: '2026-11-28', seasons: [] }
		] }) },
		seerrConfigured: true,
		qbittorrent: { status: () => ({ configured: true, state: 'ok' }), list: async options => ({ configured: true, state: 'ok', summary: { downloading: 1, rows: 1, attention: 0 }, page: { hasMore: false }, rows: [
			{ displayHash: 'deadbeef', name: 'Fixture Download', state: 'downloading', stateLabel: 'Downloading', progress: 0.5, size: 100, dlspeed: 10, eta: 5, seeds: 2, peers: 1, category: 'tv', measuredNoProgressSeconds: 0, needsAttention: false }
		], hasMore: false }) },
		dispatcharr: {
			status: () => ({ connected: true, authMode: 'api-key', needsReconnect: false }),
			channels: async () => [
				{ id: 'ch1', number: '1', name: 'BBC ONE', group: 'UK', epgId: 'bbc1', nonstop: false },
				{ id: 'ch2', number: '2', name: '24/7 Fixture', group: '24/7', epgId: '', nonstop: true }
			],
			read: async route => route.includes('accounts') ? [{ id: 1, name: 'Account', is_active: true, url: 'http://secret', key: 'secret' }]
				: route.includes('streams') ? []
					: route.includes('channels') ? [{ id: 'ch1', effective_channel_number: '1', name: 'BBC ONE', tvg_id: 'bbc1', epg_data_id: 'epg1', stream_count: 0 }]
						: []
		},
		mediaRoot: '/definitely-not-a-real-root',
		logFiles: {},
		activity: { snapshot: () => ({ active: [], recent: [] }) },
		uploadLimit: { status: () => ({ mbps: 50 }) },
		relayStatus: async () => ({ connected: true }),
		...overrides
	});
	return { tools, directory, calls };
}

test('stack.status reports the stack without leaking secrets', async t => {
	const { tools } = fixture(t);
	const result = await tools.call('stack_status');
	assert.equal(result.tellybox.up, true);
	assert.equal(result.tellybox.version, '0.26.91');
	assert.equal(result.jellyfin.up, true);
	assert.equal(result.dispatcharr.up, true);
	assert.equal(result.qbittorrent.configured, true);
	assert.equal(result.disk.configured, false);
});

test('library.search maps safe fields and library.presence returns the path', async t => {
	const { tools } = fixture(t);
	const search = await tools.call('library_search', { q: 'fixture' });
	assert.equal(search.rows.length, 1);
	assert.equal(search.rows[0].Name, 'Fixture Film');
	assert.equal('Path' in search.rows[0], false);
	const presence = await tools.call('library_presence', { q: 'fixture' });
	assert.equal(presence.found, true);
	assert.equal(presence.item.Path, '/media/film.mkv');
});

test('downloads.status is bounded, sanitized and sorted', async t => {
	const { tools } = fixture(t);
	const result = await tools.call('downloads_status', { filter: 'all', limit: 5 });
	assert.equal(result.rows.length, 1);
	assert.equal(result.rows[0].hash, 'deadbeef');
	assert.equal(result.rows[0].downloaded, 50);
	assert.equal(result.summary.downloading, 1);
	assert.equal(result.hasMore, false);
	assert.equal('savePath' in result.rows[0], false);
	assert.equal('trackerStatus' in result.rows[0], false);
});

test('downloads.item finds by display hash and declares missing fields', async t => {
	const { tools } = fixture(t);
	const result = await tools.call('downloads_item', { hash: 'dead' });
	assert.equal(result.found, true);
	assert.equal(result.row.name, 'Fixture Download');
	assert.deepEqual(result.fieldsUnavailable, ['savePath', 'contentPath', 'trackerStatus']);
});

test('requests.status returns the Seerr labels and is configured off when Seerr is absent', async t => {
	const on = fixture(t);
	const result = await on.tools.call('requests_status', { page: 1 });
	assert.equal(result.rows[0].statusLabel, 'Requested');
	assert.equal(result.totals.requests, 1);
	assert.equal(result.totals.byStatus.Requested, 1);
	const off = fixture(t, { seerrConfigured: false });
	assert.deepEqual(await off.tools.call('requests_status'), { configured: false });
});

test('requests.status totals all Seerr pages in one call', async t => {
	const pages = {
		1: [{ id: 1, title: 'One', type: 'movie', statusLabel: 'Pending approval' }],
		2: [{ id: 2, title: 'Two', type: 'movie', statusLabel: 'Requested' }],
		3: [{ id: 3, title: 'Three', type: 'tv', statusLabel: 'Requested' }]
	};
	const tools = fixture(t, { seerr: { requests: async page => ({ page, pages: 3, total: 3, items: pages[page] || [] }) } });
	const result = await tools.tools.call('requests_status', { page: 2 });
	assert.equal(result.pages, 3);
	assert.equal(result.totals.total, 3);
	assert.equal(result.page, 2);
	assert.equal(result.rows[0].title, 'Two');
	assert.equal(result.totals.requests, 3);
	assert.equal(result.totals.byStatus['Pending approval'], 1);
	assert.equal(result.totals.byStatus.Requested, 2);
	assert.equal(result.totals.pagesRead, 3);
	assert.equal(result.totals.complete, true);
});

test('dispatcharr channel reads never include stream URLs', async t => {
	const { tools } = fixture(t);
	const result = await tools.call('dispatcharr_channels', { q: 'bbc' });
	assert.equal(result.rows.length, 1);
	assert.equal(result.rows[0].name, 'BBC ONE');
	assert.equal('url' in result.rows[0], false);
	const accounts = await tools.call('dispatcharr_accounts');
	assert.equal(accounts.rows[0].url, undefined);
	assert.equal(accounts.rows[0].key, undefined);
});

test('arr.queue returns configured:false without arr.json and hides download URLs with it', async t => {
	const missing = fixture(t);
	assert.deepEqual(await missing.tools.call('arr_queue', { app: 'sonarr' }), { configured: false });

	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-arr-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'arr.json'), JSON.stringify({ sonarr: { url: 'http://sonarr.test', key: 'secret-key' } }));
	const seen = [];
	const tools = createAgentTools({
		version: '0.26.91', authDirectory: directory,
		jelly: async () => ({ Items: [] }),
		qbittorrent: { list: async () => ({ configured: false }) },
		dispatcharr: { status: () => ({ connected: false }), channels: async () => [] },
		arrFetcher: async (url, options) => {
			seen.push({ url: String(url), key: options.headers['X-Api-Key'] });
			return new Response(JSON.stringify({ records: [
				{ id: 1, title: 'Fixture', status: 'downloading', downloadUrl: 'http://tracker/secret', size: 1, sizeleft: 0 }
			] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}
	});
	const result = await tools.call('arr_queue', { app: 'sonarr' });
	assert.equal(result.rows[0].title, 'Fixture');
	assert.equal(result.rows[0].downloadUrl, undefined);
	assert.equal(seen[0].key, 'secret-key');
});

test('arr.queue caps a long Sonarr queue at 25 rows so it fits the result budget', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-arr-cap-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'arr.json'), JSON.stringify({ sonarr: { url: 'http://sonarr.test', key: 'secret-key' } }));
	const tools = createAgentTools({
		version: '0.26.92', authDirectory: directory,
		jelly: async () => ({ Items: [] }),
		qbittorrent: { list: async () => ({ configured: false }) },
		dispatcharr: { status: () => ({ connected: false }), channels: async () => [] },
		arrFetcher: async () => new Response(JSON.stringify({
			totalRecords: 100,
			records: Array.from({ length: 100 }, (_, index) => ({
				id: index + 1, title: 'Queue item ' + index, status: 'downloading', size: 1, sizeleft: 0
			}))
		}), { status: 200, headers: { 'Content-Type': 'application/json' } })
	});
	const result = await tools.call('arr_queue', { app: 'sonarr' });
	assert.equal(result.rows.length, 25);
	assert.equal(result.rows[0].title, 'Queue item 0');
	assert.ok(JSON.stringify(result).length < 48_000);

	// The advertised limit is honoured instead of always slicing 25.
	const wide = await tools.call('arr_queue', { app: 'sonarr', limit: 100 });
	assert.equal(wide.rows.length, 100);
	assert.equal(wide.limit, 100);
	assert.equal(wide.truncatedRows, false);
	assert.equal(wide.uniqueSizeComplete, true);

	const narrow = await tools.call('arr_queue', { app: 'sonarr', limit: 3 });
	assert.equal(narrow.rows.length, 3);
	assert.equal(narrow.truncatedRows, true);
	assert.equal(narrow.hasMore, true);
	assert.equal(narrow.uniqueSizeComplete, false);
});

test('arr reads the existing insights.json without requiring arr.json', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-insights-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'insights.json'), JSON.stringify({ sonarr: { url: 'http://sonarr.test', key: 'existing-key' } }));
	const seen = [];
	const tools = createAgentTools({
		version: '0.26.91', authDirectory: directory,
		insightsFile: path.join(directory, 'insights.json'),
		jelly: async () => ({ Items: [] }),
		qbittorrent: { status: () => ({ configured: false }), list: async () => ({ configured: false }) },
		dispatcharr: { status: () => ({ connected: false }), channels: async () => [], read: async () => [] },
		arrFetcher: async (url, options) => {
			seen.push({ url: String(url), key: options.headers['X-Api-Key'] });
			return new Response(JSON.stringify({ records: [{ id: 1, title: 'Existing source', status: 'downloading' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}
	});
	const result = await tools.call('arr_queue', { app: 'sonarr' });
	assert.equal(result.rows[0].title, 'Existing source');
	assert.equal(seen[0].key, 'existing-key');
});

test('logs.tail is allowlisted and redacts secrets', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-logs-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'tellybox.log');
	writeFileSync(file, 'one\ntoken=supersecret\nthree\n');
	const { tools } = fixture(t, { logFiles: { tellybox: file } });
	const result = await tools.call('logs_tail', { service: 'tellybox', lines: 10 });
	assert.equal(result.lines.length, 3);
	assert.equal(result.lines[1], '[redacted]');
	const denied = await tools.call('logs_tail', { service: 'sonarr', lines: 10 });
	assert.equal(denied.configured, false);
	const emptyFile = path.join(directory, 'empty.log');
	writeFileSync(emptyFile, '');
	const empty = fixture(t, { logFiles: { tellybox: emptyFile } });
	const emptyResult = await empty.tools.call('logs_tail', { service: 'tellybox', lines: 10 });
	assert.equal(emptyResult.configured, false);
	assert.match(emptyResult.reason, /empty/i);
});

test('downloads_status sorts by stateBucket, not the raw qBittorrent state', async t => {	const qbittorrent = {
		status: () => ({ configured: true, state: 'ok' }),
		list: async () => ({
			configured: true, state: 'ok', summary: { rows: 3, attention: 0, downloading: 1 }, page: { hasMore: false },
			rows: [
				{ displayHash: 'seed', name: 'Seeding', state: 'stalledUP', stateBucket: 'seeding', progress: 1, size: 1 },
				{ displayHash: 'paused', name: 'Paused', state: 'pausedUP', stateBucket: 'paused', progress: 1, size: 1 },
				{ displayHash: 'download', name: 'Downloading', state: 'forcedDL', stateBucket: 'downloading', progress: 0.2, size: 1 },
				{ displayHash: 'error', name: 'Error row', state: 'missingFiles', stateBucket: 'other', progress: 0.4, size: 1, needsAttention: false }
			]
		})
	};
	const { tools } = fixture(t, { qbittorrent });
	const result = await tools.call('downloads_status', {});
	assert.deepEqual(result.rows.map(row => row.name), ['Error row', 'Downloading', 'Paused', 'Seeding']);
	assert.deepEqual(result.rows.map(row => row.stateBucket), ['other', 'downloading', 'paused', 'seeding']);
});

test('watching_now lists playing and paused sessions, then the empty message', async t => {
	const sessions = [
		{
			Id: 's1', UserName: 'Alice', DeviceName: 'Bedroom TV', Client: 'Android TV', IsLocal: false,
			NowPlayingItem: { Name: 'Film', Type: 'Movie', MediaSources: [{ Bitrate: 8_000_000 }], MediaStreams: [{ Type: 'Video', Codec: 'hevc', BitDepth: 10, Height: 1080 }, { Type: 'Audio', Codec: 'eac3', Channels: 6, ChannelLayout: '5.1' }] },
			PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: 1234 * 10_000_000, PlayMethod: 'DirectPlay' }
		},
		{
			Id: 's2', UserName: 'Bob', DeviceName: 'Kitchen', Client: 'Web', IsLocal: true,
			NowPlayingItem: { Name: 'News', Type: 'TvChannel', CurrentProgram: { Name: 'Evening News' }, MediaSources: [{ Bitrate: 4_000_000 }] },
			PlayState: { IsPaused: true, IsPlaying: false, PositionTicks: 60 * 10_000_000, PlayMethod: 'DirectStream' }
		}
	];
	const activity = { snapshot: () => ({ active: [{ deviceName: 'Bedroom TV', personName: 'Alice', title: 'Film', state: 'playing', position: 1234, mediaRoute: 'remote', method: 'hls' }], recent: [] }) };
	const { tools } = fixture(t, { jelly: async route => route === '/Sessions' ? sessions : {}, activity });
	const result = await tools.call('watching_now', {});
	assert.equal(result.count, 2);
	assert.equal(result.transcoding, 0);
	assert.equal(result.direct, 2);
	assert.equal(result.summary, '2 active streams, 0 transcoding.');
	assert.equal(result.rows[0].who, 'Alice');
	assert.equal(result.rows[0].device, 'Bedroom TV');
	assert.equal(result.rows[0].route, 'remote');
	assert.equal(result.rows[0].state, 'playing');
	assert.equal(result.rows[0].positionSeconds, 1234);
	assert.equal(result.rows[1].state, 'paused');
	assert.equal(result.rows[1].title, 'Evening News', 'live TV uses the current programme title');

	const empty = fixture(t, { jelly: async () => [] });
	const none = await empty.tools.call('watching_now', {});
	assert.equal(none.count, 0);
	assert.equal(none.summary, 'No one is watching right now.');
	assert.deepEqual(none.rows, []);
});

test('title_lookup finds library and catalogue matches with links', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-lookup-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const tools = createAgentTools({
		version: '0.26.93', authDirectory: directory,
		jelly: async route => route.startsWith('/Items?')
			? { Items: [{ Id: 'abc123', Name: 'The Circle', Type: 'Series', ProductionYear: 2020 }] }
			: route === '/Users' ? [] : { Items: [] },
		seerr: { browse: async (term, page, type) => ({ items: [
			{ id: 44, title: 'The Circle', mediaType: 'tv', date: '2020-01-01', requestable: true, statusLabel: 'Not requested' },
			{ id: 45, title: 'The Circle', mediaType: 'movie', date: '2015-01-01', requestable: true, statusLabel: 'Not requested' }
		] }) },
		seerrConfigured: true,
		qbittorrent: { status: () => ({ configured: false }), list: async () => ({ configured: false }) },
		dispatcharr: { status: () => ({ connected: false }), channels: async () => [] }
	});
	const result = await tools.call('title_lookup', { title: 'The Circle' });
	assert.equal(result.local[0].type, 'tv');
	assert.equal(result.local[0].where, 'library');
	assert.match(result.local[0].link, /\/\?item=abc123/);
	assert.equal(result.catalogue.length, 2);
	assert.equal(result.catalogue[0].link, '/discover?type=tv&title=44');
	assert.equal(result.catalogue[1].link, '/discover?type=movie&title=45');
	assert.equal(result.catalogue[0].requestable, true);
	assert.match(result.searchLink, /\/search\?q=The%20Circle/);
});

test('users_status returns counts only, never names, codes or addresses', async t => {
	const { tools } = fixture(t);
	assert.ok(tools.names.includes('users_status'));
	const result = await tools.call('users_status', {});
	assert.equal(result.tellyboxDevices.total, 4);
	assert.equal(result.tellyboxDevices.approved, 1);
	assert.equal(result.tellyboxDevices.pending, 1);
	assert.equal(result.tellyboxDevices.revoked, 1);
	assert.equal(result.tellyboxDevices.expired, 1);
	assert.equal(result.tellyboxDevices.admins, 1);
	assert.equal(result.tellyboxDevices.viewers, 0);
	assert.equal(result.jellyfinUsers.total, 3);
	assert.equal(result.jellyfinUsers.administrators, 1);
	assert.equal(result.jellyfinUsers.disabled, 1);
	assert.equal(result.dispatcharrAccounts.total, 1);
	assert.equal(result.dispatcharrAccounts.active, 1);
	assert.equal(result.total.jellyfinUsers, 3);
	const serialized = JSON.stringify(result);
	for (const hidden of ['http://secret', 'test-key', 'a1', 'a2', 'a3', 'a4', 'Alice', 'Bedroom']) {
		assert.equal(serialized.includes(hidden), false, hidden + ' must not appear in users_status');
	}
});

test('playback_diagnose reports transcode, remote bitrate, stall and high load evidence', async t => {
	const os = await import('node:os');
	const original = os.default.loadavg;
	os.default.loadavg = () => [64, 1, 1];
	t.after(() => { os.default.loadavg = original; });
	let position = 100;
	const session = {
		Id: 's1', UserName: 'Alice', DeviceName: 'Bedroom TV', Client: 'Android TV', IsLocal: false,
		LastActivityDate: new Date().toISOString(),
		NowPlayingItem: { Name: 'Film', Type: 'Movie', MediaSources: [{ Bitrate: 10_000_000 }], MediaStreams: [{ Type: 'Video', Codec: 'hevc', BitDepth: 10, Height: 1080 }, { Type: 'Audio', Codec: 'eac3', Channels: 6, ChannelLayout: '5.1' }] },
		PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: position * 10_000_000, PlayMethod: 'Transcode' },
		TranscodingInfo: { VideoCodec: 'h264', AudioCodec: 'aac', Bitrate: 3_000_000, TranscodeReasons: ['VideoCodecNotSupported'] }
	};
	const activity = { snapshot: () => ({ active: [{ deviceName: 'Bedroom TV', personName: 'Alice', title: 'Film', state: 'playing', position, mediaRoute: 'remote', method: 'hls' }], recent: [] }) };
	const { tools } = fixture(t, {
		jelly: async route => route === '/Sessions' ? [{ ...session, PlayState: { ...session.PlayState, PositionTicks: position * 10_000_000 } }] : {},
		activity,
		uploadLimit: { status: () => ({ mbps: 5 }) },
		relayStatus: async () => ({ connected: false })
	});
	const result = await tools.call('playback_diagnose', { query: 'bedroom tv', sampleMs: 1 });
	assert.equal(result.count, 1);
	assert.equal(result.ambiguous, false);
	assert.equal(result.sessions[0].stalled, true);
	assert.equal(result.sessions[0].positionDeltaSeconds, 0);
	assert.ok(result.sessions[0].stalledForSeconds >= 1);
	assert.equal(result.sessions[0].playMethod, 'Transcode');
	assert.equal(result.sessions[0].transcodeReasons[0], 'VideoCodecNotSupported');
	assert.ok(result.findings.some(value => /Transcoding/.test(value)));
	assert.ok(result.findings.some(value => /Position has not advanced/.test(value)));
	assert.ok(result.findings.some(value => /below the 5 Mbps upload limit/.test(value)));
	assert.ok(result.findings.some(value => /relay reports disconnected/.test(value)));
	assert.ok(result.findings.some(value => /Load average/.test(value)));
	assert.equal(result.server.uploadLimitMbps, 5);
	assert.equal(result.server.relay.connected, false);
});

test('playback_diagnose returns empty and ambiguous results without leaking secrets', async t => {
	const empty = fixture(t, { jelly: async () => [] });
	const none = await empty.tools.call('playback_diagnose', { query: 'nobody' });
	assert.equal(none.count, 0);
	assert.equal(none.ambiguous, false);
	assert.deepEqual(none.sessions, []);

	const one = {
		Id: 's1', UserName: 'Alice', DeviceName: 'Bedroom TV', Client: 'Android TV',
		NowPlayingItem: { Name: 'Film', MediaSources: [{ Bitrate: 8_000_000 }] },
		PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: 10 * 10_000_000, PlayMethod: 'DirectPlay' }
	};
	const two = { ...one, Id: 's2', DeviceName: 'Lounge TV' };
	const activity = { snapshot: () => ({ active: [], recent: [] }) };
	const { tools } = fixture(t, { jelly: async route => route === '/Sessions' ? [one, two] : {}, activity });
	const result = await tools.call('playback_diagnose', { query: 'alice' });
	assert.equal(result.count, 2);
	assert.equal(result.ambiguous, true);
	assert.equal(result.findings.length, 0);
	const serialized = JSON.stringify(result);
	for (const hidden of ['http://', 'apiKey', 'password', '192.168.', 'RemoteEndPoint', 'StreamUrl']) {
		assert.equal(serialized.includes(hidden), false, hidden);
	}
});

test('unknown tools and oversized queries return a shaped error', async t => {
	const { tools } = fixture(t);
	assert.equal((await tools.call('drop_table')).ok, false);
	assert.equal((await tools.call('library_search', { q: '' })).ok, false);
});

function writeFixture(t, overrides = {}) {
	const state = {
		now: Number.isFinite(Number(overrides.now)) ? Number(overrides.now) : 1_000_000,
		confirmation: [],
		commit: [],
		details: [],
		request: [],
		audit: [],
		issued: new Map(),
		uploadSet: [],
		uploadMbps: 50,
		uploadSchedule: []
	};
	const qbittorrent = overrides.qbittorrent !== undefined ? overrides.qbittorrent : {
		status: () => ({ configured: true, state: 'ok' }),
		list: async () => ({
			configured: true, state: 'ok', page: { hasMore: false },
			rows: [{
				id: 'a'.repeat(32), displayHash: 'deadbeef', name: 'Fixture Download',
				state: 'downloading', stateLabel: 'Downloading', size: 100, savePath: '/media/private/file.mkv'
			}]
		}),
		confirmation: async args => {
			state.confirmation.push(args);
			const token = 'qb-token-' + state.confirmation.length;
			state.issued.set(token, args.action);
			return {
				token,
				action: args.action,
				deleteFiles: args.action === 'delete-files',
				expiresAt: state.now + 60_000
			};
		},
		commit: async args => {
			state.commit.push(args);
			const action = state.issued.get(args.token);
			if (action === 'pause' || action === 'resume') {
				return {
					ok: true, outcome: action === 'pause' ? 'paused' : 'resumed', action,
					paused: action === 'pause', needsRecheck: false, verifiedAt: state.now,
					message: 'qBittorrent accepted the request.'
				};
			}
			if (action === 'recheck') {
				return {
					ok: true, outcome: 'rechecking', action: 'recheck',
					checking: true, needsRecheck: false, verifiedAt: state.now,
					message: 'qBittorrent accepted the request.'
				};
			}
			return {
				ok: true, outcome: 'removed', removed: true, deleteFiles: false,
				files: 'kept', needsRecheck: false, verifiedAt: state.now,
				message: 'qBittorrent accepted the request.'
			};
		}
	};
	const seerr = overrides.seerr !== undefined ? overrides.seerr : {
		details: async (type, id) => {
			state.details.push({ type, id });
			return {
				id, type, title: 'Fixture Show', status: 1, statusLabel: 'Not requested', requestable: true,
				seasons: Array.from({ length: 120 }, (_, index) => ({
					number: index + 1, name: 'Season ' + (index + 1), statusLabel: 'Not requested', requestable: true
				})),
				poster: 'https://secret.example/poster.jpg'
			};
		},
		request: async (body, viewer) => {
			state.request.push({ body, viewer });
			return {
				created: true,
				item: { id: body.id, title: 'Fixture Show', statusLabel: 'Requested', poster: 'https://secret.example/poster.jpg', overview: 'raw upstream payload' },
				message: 'Added to the list.'
			};
		}
	};
	const uploadLimit = overrides.uploadLimit !== undefined ? overrides.uploadLimit : {
		status: () => ({
			mbps: state.uploadMbps, defaultMbps: state.uploadMbps,
			schedule: state.uploadSchedule, timezone: 'Europe/London'
		}),
		// Records every setter call so a test can prove a preview, a rejection
		// or a replay never reached the write. One argument keeps the schedule.
		set: (value, periods) => {
			state.uploadSet.push({ value, periods });
			state.uploadMbps = value;
			if (periods !== undefined) state.uploadSchedule = periods;
			return { mbps: state.uploadMbps, defaultMbps: state.uploadMbps, schedule: state.uploadSchedule, timezone: 'Europe/London' };
		}
	};
	const { tools } = fixture(t, {
		clock: () => state.now,
		qbittorrent,
		seerr,
		seerrConfigured: overrides.seerrConfigured !== false,
		uploadLimit,
		audit: (tool, meta) => state.audit.push({ tool, meta })
	});
	return { tools, state };
}

test('download_remove previews without writing, then commits exactly once', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('download_remove', { hash: 'dead', action: 'remove' });
	assert.equal(preview.write, true);
	assert.equal(preview.needsConfirmation, true);
	assert.match(preview.confirmationToken, /^[a-f0-9]{64}$/);
	assert.equal(preview.expiresAt, 1_000_000 + 60 * 1000);
	assert.deepEqual(preview.item, { hash: 'deadbeef', name: 'Fixture Download', state: 'downloading', size: 100 });
	assert.equal(preview.action, 'remove');
	assert.match(preview.warning, /keeps the downloaded files/i);
	assert.equal(state.confirmation.length, 1);
	// The real qBittorrent guard needs the opaque row id; displayHash is the fallback.
	assert.equal(state.confirmation[0].id, 'a'.repeat(32));
	assert.match(state.confirmation[0].sessionToken, /^[a-f0-9]{64}$/);
	assert.equal(state.confirmation[0].verifyOwner(), true);
	assert.equal(state.commit.length, 0);
	const previewAudit = state.audit.at(-1);
	assert.equal(previewAudit.meta.write, true);
	assert.equal(previewAudit.meta.action, 'remove');
	assert.equal(previewAudit.meta.hash, 'deadbeef');
	assert.equal(previewAudit.meta.name, 'Fixture Download');
	const previewText = JSON.stringify(preview);
	for (const hidden of ['qb-token-', 'sessionToken', '/media/private', 'savePath']) {
		assert.equal(previewText.includes(hidden), false, hidden);
	}

	const done = await tools.call('download_remove', { confirmationToken: preview.confirmationToken });
	assert.equal(done.ok, true);
	assert.equal(done.write, true);
	assert.equal(done.removed, true);
	assert.equal(state.commit.length, 1);
	assert.equal(state.commit[0].token, 'qb-token-1');
	assert.equal(state.commit[0].sessionToken, state.confirmation[0].sessionToken);
	assert.equal(state.commit[0].verifyOwner(), true);
	assert.equal(JSON.stringify(done).includes('qb-token-'), false);
	const commitAudit = state.audit.at(-1);
	assert.equal(commitAudit.meta.write, true);
	assert.equal(commitAudit.meta.action, 'remove');
	assert.equal(commitAudit.meta.hash, 'deadbeef');
	assert.equal(commitAudit.meta.name, 'Fixture Download');

	const replay = await tools.call('download_remove', { confirmationToken: preview.confirmationToken });
	assert.equal(replay.ok, false);
	assert.equal(state.commit.length, 1, 'a replay must not write');
});

test('download_remove binds the token to the action and can resolve by exact name', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('download_remove', { name: 'Fixture Download', action: 'delete-files' });
	assert.equal(preview.action, 'delete-files');
	assert.match(preview.warning, /cannot be undone/i);
	const mismatch = await tools.call('download_remove', { confirmationToken: preview.confirmationToken, action: 'remove' });
	assert.equal(mismatch.ok, false);
	assert.match(mismatch.error, /different action/i);
	assert.equal(state.commit.length, 0);
	const done = await tools.call('download_remove', { confirmationToken: preview.confirmationToken, name: 'Fixture Download' });
	assert.equal(done.ok, true);
	assert.equal(state.commit.length, 1);
});

test('download_remove refuses a row without an opaque confirmation id', async t => {
	const { tools, state } = writeFixture(t, {
		qbittorrent: {
			list: async () => ({
				configured: true, page: { hasMore: false },
				rows: [{ displayHash: 'deadbeef', name: 'Fixture Download', state: 'pausedDL', size: 1 }]
			}),
			confirmation: async args => {
				state.confirmation.push(args);
				return { token: 'qb-token-legacy', action: args.action, expiresAt: state.now + 60_000 };
			},
			commit: async args => { state.commit.push(args); return { ok: true, removed: true }; }
		}
	});
	const preview = await tools.call('download_remove', { hash: 'dead', action: 'remove' });
	assert.equal(preview.found, false);
	assert.match(preview.error, /confirmable row id/i);
	assert.equal(state.confirmation.length, 0);
	assert.equal(state.commit.length, 0);
});

test('download_remove rejects expired, unknown and configured-off calls without writing', async t => {
	const { tools, state } = writeFixture(t, { now: 5_000_000 });
	const preview = await tools.call('download_remove', { hash: 'dead', action: 'remove' });
	state.now += 5 * 60 * 1000;
	const expired = await tools.call('download_remove', { confirmationToken: preview.confirmationToken });
	assert.equal(expired.ok, false);
	assert.match(expired.error, /expired or was already used/i);
	assert.equal(state.commit.length, 0);

	const unknown = await tools.call('download_remove', { confirmationToken: 'f'.repeat(64) });
	assert.equal(unknown.ok, false);
	assert.equal(state.commit.length, 0);

	const off = writeFixture(t, { qbittorrent: null });
	assert.deepEqual(await off.tools.call('download_remove', { hash: 'dead', action: 'remove' }), { configured: false });
});

test('download_pause previews without writing, then commits exactly once', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('download_pause', { hash: 'dead', action: 'pause' });
	assert.equal(preview.write, true);
	assert.equal(preview.needsConfirmation, true);
	assert.match(preview.confirmationToken, /^[a-f0-9]{64}$/);
	assert.equal(preview.expiresAt, 1_000_000 + 60 * 1000);
	assert.deepEqual(preview.item, { hash: 'deadbeef', name: 'Fixture Download', state: 'downloading', size: 100 });
	assert.equal(preview.action, 'pause');
	assert.match(preview.warning, /resumed later/i);
	assert.equal(state.confirmation.length, 1);
	// The real qBittorrent guard needs the opaque row id; displayHash is the fallback.
	assert.equal(state.confirmation[0].id, 'a'.repeat(32));
	assert.equal(state.confirmation[0].action, 'pause');
	assert.match(state.confirmation[0].sessionToken, /^[a-f0-9]{64}$/);
	assert.equal(state.confirmation[0].verifyOwner(), true);
	assert.equal(state.commit.length, 0, 'a preview must not write');
	const previewAudit = state.audit.at(-1);
	assert.equal(previewAudit.meta.write, true);
	assert.equal(previewAudit.meta.action, 'pause');
	assert.equal(previewAudit.meta.hash, 'deadbeef');
	assert.equal(previewAudit.meta.name, 'Fixture Download');
	const previewText = JSON.stringify(preview);
	for (const hidden of ['qb-token-', 'sessionToken', '/media/private', 'savePath']) {
		assert.equal(previewText.includes(hidden), false, hidden);
	}

	const done = await tools.call('download_pause', { confirmationToken: preview.confirmationToken });
	assert.equal(done.ok, true);
	assert.equal(done.write, true);
	assert.equal(done.action, 'pause');
	assert.equal(done.paused, true);
	assert.deepEqual(done.item, { hash: 'deadbeef', name: 'Fixture Download' });
	assert.equal(state.commit.length, 1);
	assert.equal(state.commit[0].token, 'qb-token-1');
	assert.equal(state.commit[0].sessionToken, state.confirmation[0].sessionToken);
	assert.equal(state.commit[0].verifyOwner(), true);
	assert.equal(JSON.stringify(done).includes('qb-token-'), false);
	const commitAudit = state.audit.at(-1);
	assert.equal(commitAudit.meta.write, true);
	assert.equal(commitAudit.meta.action, 'pause');
	assert.equal(commitAudit.meta.hash, 'deadbeef');
	assert.equal(commitAudit.meta.name, 'Fixture Download');

	const replay = await tools.call('download_pause', { confirmationToken: preview.confirmationToken });
	assert.equal(replay.ok, false);
	assert.equal(state.commit.length, 1, 'a replay must not write');
});

test('download_pause binds the token to the action and can resolve by exact name', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('download_pause', { name: 'Fixture Download', action: 'resume' });
	assert.equal(preview.action, 'resume');
	assert.match(preview.warning, /downloading or seeding again/i);
	const mismatch = await tools.call('download_pause', { confirmationToken: preview.confirmationToken, action: 'pause' });
	assert.equal(mismatch.ok, false);
	assert.match(mismatch.error, /different action/i);
	const wrongHash = await tools.call('download_pause', { confirmationToken: preview.confirmationToken, hash: 'beef' });
	assert.equal(wrongHash.ok, false);
	assert.match(wrongHash.error, /different action or item/i);
	const wrongName = await tools.call('download_pause', { confirmationToken: preview.confirmationToken, name: 'Other Download' });
	assert.equal(wrongName.ok, false);
	assert.equal(state.commit.length, 0);
	// A remove token is a different kind and cannot be consumed by this tool.
	const removePreview = await tools.call('download_remove', { hash: 'dead', action: 'remove' });
	const cross = await tools.call('download_pause', { confirmationToken: removePreview.confirmationToken });
	assert.equal(cross.ok, false);
	assert.equal(state.commit.length, 0);
	const done = await tools.call('download_pause', { confirmationToken: preview.confirmationToken, name: 'Fixture Download' });
	assert.equal(done.ok, true);
	assert.equal(done.action, 'resume');
	assert.equal(done.paused, false);
	assert.equal(state.commit.length, 1);
});

test('download_pause refuses a row without an opaque confirmation id', async t => {
	const { tools, state } = writeFixture(t, {
		qbittorrent: {
			list: async () => ({
				configured: true, page: { hasMore: false },
				rows: [{ displayHash: 'deadbeef', name: 'Fixture Download', state: 'pausedDL', size: 1 }]
			}),
			confirmation: async args => {
				state.confirmation.push(args);
				return { token: 'qb-token-legacy', action: args.action, expiresAt: state.now + 60_000 };
			},
			commit: async args => { state.commit.push(args); return { ok: true, paused: true }; }
		}
	});
	const preview = await tools.call('download_pause', { hash: 'dead', action: 'pause' });
	assert.equal(preview.found, false);
	assert.match(preview.error, /confirmable row id/i);
	assert.equal(state.confirmation.length, 0);
	assert.equal(state.commit.length, 0);
});

test('download_pause rejects expired, unknown, unmatched and configured-off calls without writing', async t => {
	const { tools, state } = writeFixture(t, { now: 5_000_000 });
	const preview = await tools.call('download_pause', { hash: 'dead', action: 'pause' });
	state.now += 5 * 60 * 1000;
	const expired = await tools.call('download_pause', { confirmationToken: preview.confirmationToken });
	assert.equal(expired.ok, false);
	assert.match(expired.error, /expired or was already used/i);
	assert.equal(state.commit.length, 0);

	const unknown = await tools.call('download_pause', { confirmationToken: 'f'.repeat(64) });
	assert.equal(unknown.ok, false);
	assert.equal(state.commit.length, 0);

	const missing = await tools.call('download_pause', { hash: 'ffff', action: 'pause' });
	assert.equal(missing.found, false);
	assert.equal((await tools.call('download_pause', { action: 'pause' })).ok, false);
	assert.equal((await tools.call('download_pause', { hash: 'dead', action: 'remove' })).ok, false);
	assert.equal(state.confirmation.length, 1);
	assert.equal(state.commit.length, 0);

	const off = writeFixture(t, { qbittorrent: null });
	assert.deepEqual(await off.tools.call('download_pause', { hash: 'dead', action: 'pause' }), { configured: false });
});

test('download_recheck previews without writing, then commits exactly once', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('download_recheck', { hash: 'dead' });
	assert.equal(preview.write, true);
	assert.equal(preview.needsConfirmation, true);
	assert.match(preview.confirmationToken, /^[a-f0-9]{64}$/);
	assert.equal(preview.expiresAt, 1_000_000 + 60 * 1000);
	assert.deepEqual(preview.item, { hash: 'deadbeef', name: 'Fixture Download', state: 'downloading', size: 100 });
	assert.equal(preview.action, 'recheck');
	assert.match(preview.warning, /recheck/i);
	assert.equal(state.confirmation.length, 1);
	// The real qBittorrent guard needs the opaque row id; displayHash is the fallback.
	assert.equal(state.confirmation[0].id, 'a'.repeat(32));
	assert.equal(state.confirmation[0].action, 'recheck');
	assert.match(state.confirmation[0].sessionToken, /^[a-f0-9]{64}$/);
	assert.equal(state.confirmation[0].verifyOwner(), true);
	assert.equal(state.commit.length, 0, 'a preview must not write');
	const previewAudit = state.audit.at(-1);
	assert.equal(previewAudit.meta.write, true);
	assert.equal(previewAudit.meta.action, 'recheck');
	assert.equal(previewAudit.meta.hash, 'deadbeef');
	assert.equal(previewAudit.meta.name, 'Fixture Download');
	const previewText = JSON.stringify(preview);
	for (const hidden of ['qb-token-', 'sessionToken', '/media/private', 'savePath']) {
		assert.equal(previewText.includes(hidden), false, hidden);
	}
	assert.equal(JSON.stringify(state.audit).includes(preview.confirmationToken), false, 'the audit must never carry the token');

	const done = await tools.call('download_recheck', { confirmationToken: preview.confirmationToken });
	assert.equal(done.ok, true);
	assert.equal(done.write, true);
	assert.equal(done.action, 'recheck');
	assert.equal(done.checking, true);
	assert.deepEqual(done.item, { hash: 'deadbeef', name: 'Fixture Download' });
	assert.equal(state.commit.length, 1);
	assert.equal(state.commit[0].token, 'qb-token-1');
	assert.equal(state.commit[0].sessionToken, state.confirmation[0].sessionToken);
	assert.equal(state.commit[0].verifyOwner(), true);
	assert.equal(JSON.stringify(done).includes('qb-token-'), false);
	const commitAudit = state.audit.at(-1);
	assert.equal(commitAudit.meta.write, true);
	assert.equal(commitAudit.meta.action, 'recheck');
	assert.equal(commitAudit.meta.hash, 'deadbeef');
	assert.equal(commitAudit.meta.name, 'Fixture Download');
	assert.equal(JSON.stringify(state.audit).includes(preview.confirmationToken), false);

	const replay = await tools.call('download_recheck', { confirmationToken: preview.confirmationToken });
	assert.equal(replay.ok, false);
	assert.equal(state.commit.length, 1, 'a replay must not write');
});

test('download_recheck binds the token to the item and resolves by exact name', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('download_recheck', { name: 'Fixture Download' });
	assert.equal(preview.action, 'recheck');
	const wrongHash = await tools.call('download_recheck', { confirmationToken: preview.confirmationToken, hash: 'beef' });
	assert.equal(wrongHash.ok, false);
	assert.match(wrongHash.error, /different action or item/i);
	const wrongName = await tools.call('download_recheck', { confirmationToken: preview.confirmationToken, name: 'Other Download' });
	assert.equal(wrongName.ok, false);
	assert.equal(state.commit.length, 0);
	// A remove or pause token is a different kind and cannot be consumed here,
	// nor a recheck token by the other download write tools.
	const removePreview = await tools.call('download_remove', { hash: 'dead', action: 'remove' });
	assert.equal((await tools.call('download_recheck', { confirmationToken: removePreview.confirmationToken })).ok, false);
	assert.equal((await tools.call('download_remove', { confirmationToken: preview.confirmationToken })).ok, false);
	assert.equal((await tools.call('download_pause', { confirmationToken: preview.confirmationToken, action: 'pause' })).ok, false);
	assert.equal(state.commit.length, 0);
	const done = await tools.call('download_recheck', { confirmationToken: preview.confirmationToken, name: 'Fixture Download' });
	assert.equal(done.ok, true);
	assert.equal(done.action, 'recheck');
	assert.equal(state.commit.length, 1);
});

test('download_recheck consumes a token once even for concurrent confirms', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('download_recheck', { hash: 'dead' });
	const [first, second] = await Promise.all([
		tools.call('download_recheck', { confirmationToken: preview.confirmationToken }),
		tools.call('download_recheck', { confirmationToken: preview.confirmationToken })
	]);
	assert.equal([first.ok, second.ok].filter(ok => ok === true).length, 1);
	assert.equal(state.commit.length, 1);
});

test('download_recheck rejects expired, unknown and configured-off calls without writing', async t => {
	const { tools, state } = writeFixture(t, { now: 5_000_000 });
	const preview = await tools.call('download_recheck', { hash: 'dead' });
	state.now += 5 * 60 * 1000;
	const expired = await tools.call('download_recheck', { confirmationToken: preview.confirmationToken });
	assert.equal(expired.ok, false);
	assert.match(expired.error, /expired or was already used/i);
	assert.equal(state.commit.length, 0);

	const unknown = await tools.call('download_recheck', { confirmationToken: 'f'.repeat(64) });
	assert.equal(unknown.ok, false);
	assert.equal(state.commit.length, 0);

	const missing = await tools.call('download_recheck', { hash: 'ffff' });
	assert.equal(missing.found, false);
	assert.equal((await tools.call('download_recheck', {})).ok, false);
	assert.equal(state.commit.length, 0);

	const off = writeFixture(t, { qbittorrent: null });
	assert.deepEqual(await off.tools.call('download_recheck', { hash: 'dead' }), { configured: false });
});

test('request_title previews details without requesting, then requests exactly once', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('request_title', { type: 'tv', id: '123', seasons: [2, '1', 2] });
	assert.equal(preview.write, true);
	assert.equal(preview.needsConfirmation, true);
	assert.match(preview.confirmationToken, /^[a-f0-9]{64}$/);
	assert.equal(preview.title, 'Fixture Show');
	assert.equal(preview.type, 'tv');
	assert.equal(preview.id, 123);
	assert.equal(preview.requestable, true);
	assert.deepEqual(preview.seasons.map(season => season.number), [1, 2]);
	assert.equal(state.details.length, 1);
	assert.deepEqual(state.details[0], { type: 'tv', id: 123 });
	assert.equal(state.request.length, 0);

	const done = await tools.call('request_title', { confirmationToken: preview.confirmationToken });
	assert.equal(done.ok, true);
	assert.equal(done.write, true);
	assert.equal(done.created, true);
	assert.equal(done.title, 'Fixture Show');
	assert.deepEqual(state.request[0].body, { type: 'tv', id: 123, seasons: [1, 2] });
	assert.deepEqual(state.request[0].viewer, { personName: 'Tellybox assistant', deviceName: 'Assistant', ip: 'agent' });
	const text = JSON.stringify(done);
	for (const hidden of [preview.confirmationToken, 'secret.example', 'raw upstream payload', 'poster']) {
		assert.equal(text.includes(hidden), false, hidden);
	}

	const replay = await tools.call('request_title', { confirmationToken: preview.confirmationToken });
	assert.equal(replay.ok, false);
	assert.equal(state.request.length, 1, 'a replay must not request again');
});

test('request_title caps seasons at 100 after sorting and deduplicating', async t => {
	const { tools } = writeFixture(t);
	const seasons = Array.from({ length: 150 }, (_, index) => 150 - index);
	const preview = await tools.call('request_title', { type: 'tv', id: 9, seasons });
	assert.equal(preview.seasons.length, 100);
	assert.deepEqual(preview.seasons.map(season => season.number), Array.from({ length: 100 }, (_, index) => index + 1));
});

test('request_title rejects mismatched tokens, expiry and invalid input without requesting', async t => {
	const { tools, state } = writeFixture(t, { now: 8_000_000 });
	const preview = await tools.call('request_title', { type: 'tv', id: 7, seasons: [1, 2] });
	const mismatchType = await tools.call('request_title', { confirmationToken: preview.confirmationToken, type: 'movie' });
	assert.equal(mismatchType.ok, false);
	const mismatchId = await tools.call('request_title', { confirmationToken: preview.confirmationToken, id: 8 });
	assert.equal(mismatchId.ok, false);
	const mismatchSeasons = await tools.call('request_title', { confirmationToken: preview.confirmationToken, seasons: [1] });
	assert.equal(mismatchSeasons.ok, false);
	assert.equal(state.request.length, 0);

	state.now += 5 * 60 * 1000;
	const expired = await tools.call('request_title', { confirmationToken: preview.confirmationToken });
	assert.equal(expired.ok, false);
	assert.match(expired.error, /expired or was already used/i);
	assert.equal(state.request.length, 0);

	for (const args of [
		{ type: 'podcast', id: 1 },
		{ type: 'movie', id: 0 },
		{ type: 'movie', id: 1.5 },
		{ type: 'movie', id: '01' },
		{ type: 'tv', id: 1 },
		{ type: 'tv', id: 1, seasons: [0] },
		{ type: 'tv', id: 1, seasons: [1.5] },
		{ type: 'tv', id: 1, seasons: ['x'] }
	]) {
		assert.equal((await tools.call('request_title', args)).ok, false, JSON.stringify(args));
	}
	const off = writeFixture(t, { seerrConfigured: false });
	assert.deepEqual(await off.tools.call('request_title', { type: 'movie', id: 1 }), { configured: false });
	const noRequest = writeFixture(t, { seerr: { details: async () => ({ title: 'No request' }) } });
	assert.deepEqual(await noRequest.tools.call('request_title', { type: 'movie', id: 1 }), { configured: false });
});

test('bandwidth_limit previews without writing, then applies exactly once', async t => {
	const { tools, state } = writeFixture(t);
	assert.ok(tools.definitions.some(tool => tool.name === 'bandwidth_limit' && tool.inputSchema.properties.mbps.type === 'integer'));
	// MCP exposes the tellybox_ spelling; both must reach the same tool.
	const preview = await tools.call('tellybox_bandwidth_limit', { mbps: 20 });
	assert.equal(preview.write, true);
	assert.equal(preview.needsConfirmation, true);
	assert.match(preview.confirmationToken, /^[a-f0-9]{64}$/);
	assert.equal(preview.expiresAt, 1_000_000 + 60 * 1000);
	assert.equal(preview.action, 'set');
	assert.equal(preview.mbps, 20);
	assert.equal(preview.currentMbps, 50);
	assert.equal(preview.currentDefaultMbps, 50);
	assert.equal(preview.schedulePeriods, 0);
	assert.match(preview.warning, /caps the server's total upload/i);
	assert.equal(state.uploadSet.length, 0, 'a preview must not write');
	const previewAudit = state.audit.at(-1);
	assert.equal(previewAudit.tool, 'bandwidth_limit');
	assert.equal(previewAudit.meta.write, true);
	assert.equal(previewAudit.meta.preview, true);
	assert.equal(previewAudit.meta.action, 'set');
	assert.equal(previewAudit.meta.mbps, 20);
	assert.equal(JSON.stringify(state.audit).includes(preview.confirmationToken), false, 'the audit must never carry the token');

	const done = await tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken });
	assert.equal(done.ok, true);
	assert.equal(done.write, true);
	assert.equal(done.action, 'set');
	assert.equal(done.mbps, 20);
	assert.equal(done.currentMbps, 20);
	assert.deepEqual(state.uploadSet, [{ value: 20, periods: undefined }]);
	assert.equal(JSON.stringify(done).includes(preview.confirmationToken), false);
	const applyAudit = state.audit.at(-1);
	assert.equal(applyAudit.meta.write, true);
	assert.equal(applyAudit.meta.preview, undefined);
	assert.equal(applyAudit.meta.action, 'set');
	assert.equal(applyAudit.meta.mbps, 20);
	assert.equal(JSON.stringify(state.audit).includes(preview.confirmationToken), false);

	const replay = await tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken });
	assert.equal(replay.ok, false);
	assert.match(replay.error, /expired or was already used/i);
	assert.equal(state.uploadSet.length, 1, 'a replay must not write');
});

test('bandwidth_limit consumes a token once even for concurrent confirms', async t => {
	const { tools, state } = writeFixture(t);
	const preview = await tools.call('bandwidth_limit', { mbps: 10 });
	const [first, second] = await Promise.all([
		tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken }),
		tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken })
	]);
	assert.equal([first.ok, second.ok].filter(ok => ok === true).length, 1);
	assert.equal(state.uploadSet.length, 1);
});

test('bandwidth_limit rejects out-of-bounds and non-integer values without writing', async t => {
	const { tools, state } = writeFixture(t);
	// The exact values upload-limit.mjs refuses, plus ambiguous input.
	for (const mbps of [-1, 1001, 0.5, NaN, Infinity, '50', null, true]) {
		const result = await tools.call('bandwidth_limit', { mbps });
		assert.equal(result.ok, false, JSON.stringify(mbps));
		assert.match(result.error, /whole number from 1 to 1000 Mbps/i);
	}
	assert.equal((await tools.call('bandwidth_limit', {})).ok, false);
	assert.equal((await tools.call('bandwidth_limit', { mbps: 20, clear: true })).ok, false);
	assert.equal(state.uploadSet.length, 0);
	// The exact bounds upload-limit.mjs accepts preview cleanly, still no write.
	for (const mbps of [0, 1, 1000]) {
		const preview = await tools.call('bandwidth_limit', { mbps });
		assert.equal(preview.needsConfirmation, true, String(mbps));
		assert.equal(preview.mbps, mbps);
	}
	assert.equal(state.uploadSet.length, 0);
});

test('bandwidth_limit clear removes the cap and keeps the schedule', async t => {
	const { tools, state } = writeFixture(t);
	state.uploadMbps = 30;
	state.uploadSchedule = [{ start: '02:00', end: '06:00', mbps: 10 }];
	const preview = await tools.call('bandwidth_limit', { clear: true });
	assert.equal(preview.action, 'clear');
	assert.equal(preview.mbps, 0);
	assert.equal(preview.currentMbps, 30);
	assert.equal(preview.currentDefaultMbps, 30);
	assert.equal(preview.schedulePeriods, 1);
	assert.match(preview.warning, /removes the upload cap/i);
	assert.match(preview.warning, /Scheduled upload periods still apply/i);
	assert.equal(state.uploadSet.length, 0);
	const done = await tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken, clear: true });
	assert.equal(done.ok, true);
	assert.equal(done.action, 'clear');
	assert.equal(done.mbps, 0);
	assert.equal(done.schedulePeriods, 1);
	assert.deepEqual(state.uploadSet, [{ value: 0, periods: undefined }]);
	assert.deepEqual(state.uploadSchedule, [{ start: '02:00', end: '06:00', mbps: 10 }]);
});

test('bandwidth_limit binds the token to the reviewed value and rejects expiry without writing', async t => {
	const { tools, state } = writeFixture(t, { now: 5_000_000 });
	const preview = await tools.call('bandwidth_limit', { mbps: 25 });
	const mismatch = await tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken, mbps: 30 });
	assert.equal(mismatch.ok, false);
	assert.match(mismatch.error, /different action or item/i);
	const clearMismatch = await tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken, clear: true });
	assert.equal(clearMismatch.ok, false);
	assert.equal(state.uploadSet.length, 0);
	// A pause token is a different kind and cannot be consumed by this tool,
	// nor a bandwidth token by download_pause.
	const pausePreview = await tools.call('download_pause', { hash: 'dead', action: 'pause' });
	assert.equal((await tools.call('bandwidth_limit', { confirmationToken: pausePreview.confirmationToken })).ok, false);
	assert.equal((await tools.call('download_pause', { confirmationToken: preview.confirmationToken })).ok, false);
	assert.equal(state.uploadSet.length, 0);
	assert.equal(state.commit.length, 0);

	// Expiry is inclusive: at expiresAt the token is already dead.
	state.now = preview.expiresAt;
	const expired = await tools.call('bandwidth_limit', { confirmationToken: preview.confirmationToken });
	assert.equal(expired.ok, false);
	assert.match(expired.error, /expired or was already used/i);
	const unknown = await tools.call('bandwidth_limit', { confirmationToken: 'f'.repeat(64) });
	assert.equal(unknown.ok, false);
	assert.equal(state.uploadSet.length, 0);

	const fresh = await tools.call('bandwidth_limit', { mbps: 25 });
	const applied = await tools.call('bandwidth_limit', { confirmationToken: fresh.confirmationToken, mbps: 25 });
	assert.equal(applied.ok, true);
	assert.deepEqual(state.uploadSet, [{ value: 25, periods: undefined }]);

	const off = writeFixture(t, { uploadLimit: null });
	assert.deepEqual(await off.tools.call('bandwidth_limit', { mbps: 20 }), { configured: false });
});

async function mcpFixture(t, token = 'a'.repeat(64)) {
	const app = express();
	app.use(express.json());
	const tools = {
		definitions: [{ name: 'stack_status', description: 'status', inputSchema: { type: 'object', properties: {} } }],
		names: ['stack_status'],
		call: async name => ({ ok: true, tool: name })
	};
	installAgentMcp(app, { token, resolve: () => tools, version: '0.26.91' });
	const server = app.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	return `http://127.0.0.1:${server.address().port}`;
}

test('MCP initialize, tools/list and tools/call work with the bearer token', async t => {
	const base = await mcpFixture(t);
	const post = body => fetch(base + '/api/agent/mcp', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + 'a'.repeat(64) },
		body: JSON.stringify(body)
	});
	const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
	assert.equal(init.status, 200);
	assert.equal((await init.json()).result.serverInfo.name, 'tellybox');
	const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
	assert.equal((await list.json()).result.tools[0].name, 'stack_status');
	const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'stack_status', arguments: {} } });
	const body = await call.json();
	assert.equal(body.result.content[0].type, 'text');
	assert.match(body.result.content[0].text, /stack_status/);
});

test('MCP rejects a missing token and a public method surface is explicit', async t => {
	const base = await mcpFixture(t);
	const denied = await fetch(base + '/api/agent/mcp', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
	});
	assert.equal(denied.status, 401);
	const get = await fetch(base + '/api/agent/mcp');
	assert.equal(get.status, 405);
});

test('MCP rejects a weak token with 503 and classifies public peers as forbidden', async t => {
	const base = await mcpFixture(t, 'short');
	const response = await fetch(base + '/api/agent/mcp', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: 'Bearer short' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
	});
	assert.equal(response.status, 503);
	assert.equal(privatePeer({ socket: { remoteAddress: '127.0.0.1' } }), true);
	assert.equal(privatePeer({ socket: { remoteAddress: '::1' } }), true);
	assert.equal(privatePeer({ socket: { remoteAddress: '10.2.3.4' } }), true);
	assert.equal(privatePeer({ socket: { remoteAddress: '203.0.113.9' } }), false);
});
