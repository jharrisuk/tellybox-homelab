/* Saturday-only display for the 3PM Football group (channels 660-678).
 *
 * The schedule is display-only: the guide, live guide, Home live rows and
 * channel search omit the group outside Saturday (Europe/London), while direct
 * playback by channel id, recordings and existing links keep working.
 *
 * The route fixture uses loopback Jellyfin/Dispatcharr mocks. The schedule
 * clock is injected through TELLYBOX_SCHEDULE_NOW so one process can assert
 * Saturday, Sunday, a configuration override and a malformed-config fail-open.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	createGroupVisibility, filterGuide, filterScheduledHomeFeed, loadSchedule, visibleNow, weekdayIn
} from '../group-schedule.mjs';

const SATURDAY = Date.parse('2026-12-05T12:00:00Z');
const SUNDAY = Date.parse('2026-12-06T12:00:00Z');
const MONDAY = Date.parse('2026-12-07T12:00:00Z');

test('the default schedule hides 3PM Football outside Saturday and leaves other groups alone', () => {
	assert.equal(visibleNow('3PM Football', { now: SATURDAY }), true);
	assert.equal(visibleNow('3PM Football', { now: SUNDAY }), false);
	assert.equal(visibleNow('UK | 3PM Football', { now: SUNDAY }), false, 'the raw playlist group is the same group');
	assert.equal(visibleNow({ Group: '3PM Football' }, { now: SUNDAY }), false, 'a channel object uses its display group');
	assert.equal(visibleNow('Sports', { now: SUNDAY }), true);
	assert.equal(visibleNow('', { now: SUNDAY }), true);
	assert.equal(visibleNow(undefined, { now: SUNDAY }), true);
});

test('the weekday is resolved in Europe/London at the local-day boundary', () => {
	// 23:30 UTC on Saturday is already 00:30 Sunday in summer (BST).
	assert.equal(weekdayIn('Europe/London', Date.parse('2026-06-27T23:30:00Z')), 0);
	assert.equal(weekdayIn('UTC', Date.parse('2026-06-27T23:30:00Z')), 6);
	assert.equal(visibleNow('3PM Football', { now: Date.parse('2026-06-27T23:30:00Z') }), false);
	// 22:30 UTC is 23:30 Saturday in London, so the group is still visible.
	assert.equal(visibleNow('3PM Football', { now: Date.parse('2026-06-27T22:30:00Z') }), true);
});

test('a configuration override replaces the default day, and malformed configuration fails open', () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'group-schedule-'));
	const file = path.join(directory, 'configuration.json');
	try {
		writeFileSync(file, JSON.stringify({ guide: { scheduledGroups: { '3PM Football': [1] } } }));
		assert.equal(visibleNow('3PM Football', { now: MONDAY, schedule: loadSchedule(file) }), true);
		assert.equal(visibleNow('3PM Football', { now: SATURDAY, schedule: loadSchedule(file) }), false);
		assert.equal(visibleNow('Sports', { now: MONDAY, schedule: loadSchedule(file) }), true);

		// An unreadable/absent file keeps the default schedule.
		assert.equal(visibleNow('3PM Football', { now: SUNDAY, schedule: loadSchedule(path.join(directory, 'missing.json')) }), false);

		// Every malformed override fails open: Sunday becomes visible again.
		for (const text of [
			'{ not json',
			JSON.stringify({ guide: { scheduledGroups: 'nope' } }),
			JSON.stringify({ guide: { scheduledGroups: { '3PM Football': ['sat'] } } }),
			JSON.stringify({ guide: { scheduledGroups: null } })
		]) {
			writeFileSync(file, text);
			assert.equal(visibleNow('3PM Football', { now: SUNDAY, schedule: loadSchedule(file) }), true, text);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test('the per-request visibility resolves its clock and weekday once for every channel', () => {
	let clockCalls = 0;
	const visibility = createGroupVisibility({
		now: () => { clockCalls++; return SUNDAY; }
	});
	assert.equal(visibility.visible('3PM Football'), false);
	assert.equal(visibility.visible('Sports'), true);
	for (let index = 0; index < 19; index++) assert.equal(visibility.visible('Other ' + index), true);
	assert.equal(clockCalls, 1, 'the clock is read once per request, not once per channel');
	assert.equal(visibility.weekday, 0);
});

test('the guide filter drops the scheduled channels and rebuilds the group list', () => {
	const channels = [
		...Array.from({ length: 19 }, (_, index) => ({ Id: 'dispatch-live-' + index, Name: '3PM: Super Sport ' + (index + 1),
			Type: 'TvChannel', Group: '3PM Football', programmes: [] })),
		{ Id: 'dispatch-live-sport', Name: 'Sky Sports', Type: 'TvChannel', Group: 'Sports', programmes: [] }
	];
	const saturday = filterGuide({ channels, current: 0 }, createGroupVisibility({ now: SATURDAY }));
	assert.equal(saturday.channels.length, 20);
	assert.deepEqual(saturday.groups, ['3PM Football', 'Sports']);

	const sunday = filterGuide({ channels, current: 0 }, createGroupVisibility({ now: SUNDAY }));
	assert.equal(sunday.channels.length, 1);
	assert.equal(sunday.channels[0].Group, 'Sports');
	assert.deepEqual(sunday.groups, ['Sports']);
});

test('the Home filter removes only scheduled live cards and leaves VOD rows intact', () => {
	const feed = {
		rows: [
			{ id: 'live', items: [
				{ Id: 'dispatch-live-1', Type: 'TvChannel', Group: '3PM Football' },
				{ Id: 'dispatch-live-2', Type: 'TvChannel', Group: 'Sports' }
			] },
			{ id: 'football', items: [{ Id: 'dispatch-live-3', Type: 'TvChannel', Group: '3PM Football' }] },
			{ id: 'films', items: [{ Id: 'local-film', Type: 'Movie', Genres: ['Football'] }] }
		],
		featured: [{ Id: 'dispatch-live-4', Type: 'TvChannel', Group: '3PM Football' }]
	};
	const sunday = filterScheduledHomeFeed(feed, createGroupVisibility({ now: SUNDAY }));
	assert.deepEqual(sunday.rows.map(row => row.id), ['live', 'films']);
	assert.deepEqual(sunday.rows[0].items.map(item => item.Id), ['dispatch-live-2']);
	assert.equal(sunday.rows[1].items[0].Id, 'local-film');
	assert.equal(sunday.featured.length, 0);

	const saturday = filterScheduledHomeFeed(feed, createGroupVisibility({ now: SATURDAY }));
	assert.deepEqual(saturday.rows.map(row => row.id), ['live', 'football', 'films']);
	assert.equal(saturday.featured.length, 1);
});

const uuid = value => (0x10000000 + value).toString(16) + '-0000-4000-8000-' + String(value).padStart(12, '0');
const channelRow = (value, name, group, nonstop = false) => ({
	id: uuid(value), name, number: String(value), group, epgId: String(value), nonstop
});
const threePm = Array.from({ length: 19 }, (_, index) => channelRow(660 + index, '3PM: Super Sport ' + (index + 1), '3PM Football'));
// A 24/7-named 3PM channel exercises the /api/dispatcharr/channels filter path.
threePm.push(channelRow(679, '3PM 24/7 Test', '3PM Football', true));
const lineup = [
	...threePm,
	channelRow(650, 'Sky Sports Main Event', 'UK | Sports'),
	channelRow(651, 'TNT Sports 1', 'UK | Sports'),
	channelRow(652, '24/7 Sports Fixture', 'UK | Sports', true)
];

const xmlEscape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function xmltvStamp(ms) {
	const date = new Date(ms);
	const pad = value => String(value).padStart(2, '0');
	return date.getUTCFullYear() + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate())
		+ pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + ' +0000';
}

test('the live guide, nonstop list and channel search follow the schedule, but direct play does not', { timeout: 90000 }, async t => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'group-schedule-route-'));
	let origin = '';
	const dispatcharr = http.createServer((request, response) => {
		const url = new URL(request.url, origin);
		if (url.pathname === '/output/m3u') {
			const text = ['#EXTM3U', ...lineup.map(channel => '#EXTINF:-1 tvg-id="' + channel.epgId
				+ '" tvg-chno="' + channel.number + '" group-title="' + channel.group + '",' + channel.name
				+ '\n' + origin + '/proxy/ts/stream/' + channel.id)].join('\n');
			response.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
			return response.end(text);
		}
		if (url.pathname === '/output/epg') {
			const now = Date.now();
			const visible = lineup.filter(channel => !channel.nonstop);
			const text = '<?xml version="1.0" encoding="UTF-8"?><tv>'
				+ visible.map(channel => '<channel id="' + channel.epgId + '"><display-name>' + xmlEscape(channel.name) + '</display-name></channel>').join('')
				+ visible.map(channel => '<programme start="' + xmltvStamp(now - 3600000) + '" stop="' + xmltvStamp(now + 3600000)
					+ '" channel="' + channel.epgId + '"><title>' + xmlEscape(channel.name) + '</title><desc>Fixture</desc></programme>').join('')
				+ '</tv>';
			response.writeHead(200, { 'Content-Type': 'application/xml' });
			return response.end(text);
		}
		if (url.pathname.startsWith('/proxy/ts/stream/')) {
			response.writeHead(502, { 'Content-Type': 'application/json' });
			return response.end('{"detail":"synthetic refusal"}');
		}
		response.writeHead(200, { 'Content-Type': 'application/json' });
		return response.end(JSON.stringify({ results: [], next: null }));
	});
	await new Promise(resolve => dispatcharr.listen(0, '127.0.0.1', resolve));
	origin = 'http://127.0.0.1:' + dispatcharr.address().port;
	const local = http.createServer();
	await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
	Object.assign(process.env, {
		NODE_ENV: 'test', AUTH_DIR: directory, DATA_DIR: directory, CATALOGUE_CACHE_DIR: directory,
		DISPATCHARR_URL: origin, JELLYFIN_URL: 'http://127.0.0.1:1', PORT: String(local.address().port),
		LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8', PUBLIC_ORIGIN: 'https://remote.test',
		TELLYBOX_SCHEDULE_NOW: String(SATURDAY)
	});
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'fixture', token: 'fixture-only' }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'fixture-only' }));
	writeFileSync(path.join(directory, 'capabilities.json'), JSON.stringify({
		jellyfin: false, library: false, live: true, nonstop: true, vod: false, recordings: false,
		catchup: false, discover: false, comingSoon: false, introdb: false, subtitles: false,
		relayMedia: false, managedInstallation: true, canShare: false, canDownload: false
	}));
	const { app } = await import('../server.mjs');
	local.on('request', app);
	const base = 'http://127.0.0.1:' + local.address().port;
	t.after(() => {
		local.closeAllConnections(); local.close();
		dispatcharr.closeAllConnections(); dispatcharr.close();
		try { rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch {}
	});

	const setNow = value => { process.env.TELLYBOX_SCHEDULE_NOW = String(value); };
	const getJson = async route => {
		const response = await fetch(base + route);
		const body = await response.json();
		assert.equal(response.status, 200, route + ': ' + JSON.stringify(body));
		return body;
	};
	const guide = () => getJson('/api/web/live-guide');
	const threePmChannels = body => body.channels.filter(channel => channel.Group === '3PM Football');

	// Saturday: the group and its 19 guide channels are on screen.
	setNow(SATURDAY);
	const saturdayGuide = await guide();
	assert.equal(threePmChannels(saturdayGuide).length, 19);
	assert.ok(saturdayGuide.groups.includes('3PM Football'));
	assert.ok(saturdayGuide.groups.includes('Sports'));
	assert.equal(saturdayGuide.channels.filter(channel => channel.Group === 'Sports').length, 2);
	const saturdayList = await getJson('/api/dispatcharr/channels');
	assert.ok(saturdayList.groups.includes('3PM Football'), 'the nonstop group list carries the scheduled group on Saturday');
	assert.ok(saturdayList.items.some(item => item.Name === '3PM 24/7 Test'));
	const saturdaySearch = await getJson('/api/search?q=Football&scope=channels');
	assert.equal(saturdaySearch.total, 20, 'channel search finds the scheduled group on Saturday');
	assert.ok(saturdaySearch.items.every(item => item.Group === '3PM Football'));

	// Sunday: no scheduled channel in the guide, live guide rows, nonstop list or search.
	setNow(SUNDAY);
	const sundayGuide = await guide();
	assert.equal(threePmChannels(sundayGuide).length, 0);
	assert.equal(sundayGuide.groups.includes('3PM Football'), false);
	assert.deepEqual(sundayGuide.groups, ['Sports'], 'other groups and the All view remain intact');
	assert.equal(sundayGuide.channels.filter(channel => channel.Group === 'Sports').length, 2);
	const sundayList = await getJson('/api/dispatcharr/channels');
	assert.equal(sundayList.groups.includes('3PM Football'), false);
	assert.equal(sundayList.items.some(item => /3PM/.test(item.Name)), false);
	assert.equal(sundayList.groups.includes('Sports'), true);
	const sundaySearch = await getJson('/api/search?q=Football&scope=channels');
	assert.equal(sundaySearch.total, 0);

	// Direct playback by id is not gated by the display schedule.
	const play = await fetch(base + '/api/play', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ id: 'dispatch-live-' + threePm[0].id })
	});
	const played = await play.json();
	assert.notEqual(play.status, 404, JSON.stringify(played));
	assert.notEqual(played.error, 'This channel is no longer in Dispatcharr.');
	const missing = await fetch(base + '/api/play', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ id: 'dispatch-live-' + uuid(9999) })
	});
	assert.equal(missing.status, 404, 'a genuinely unknown channel still resolves as missing');

	// A configuration override with a different day replaces the default.
	writeFileSync(path.join(directory, 'configuration.json'), JSON.stringify({ guide: { scheduledGroups: { '3PM Football': [1] } } }));
	setNow(MONDAY);
	assert.equal(threePmChannels(await guide()).length, 19, 'Monday is now the scheduled day');
	setNow(SATURDAY);
	assert.equal(threePmChannels(await guide()).length, 0, 'Saturday is no longer scheduled');

	// Malformed configuration fails open instead of hiding the group.
	writeFileSync(path.join(directory, 'configuration.json'), '{ not json');
	setNow(SUNDAY);
	assert.equal(threePmChannels(await guide()).length, 19);
	writeFileSync(path.join(directory, 'configuration.json'), JSON.stringify({ guide: { scheduledGroups: 'nope' } }));
	assert.equal(threePmChannels(await guide()).length, 19);
});
