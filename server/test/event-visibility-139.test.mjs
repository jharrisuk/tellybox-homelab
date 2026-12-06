/* EPG-driven event visibility (PPV-style groups).
 *
 * An event group is display-only, like the Saturday 3PM schedule: the guide,
 * live guide, nonstop list, Home live rows and channel search omit a channel
 * unless its EPG has a programme covering now, starting inside the lookahead,
 * or ended inside the grace window. Event groups fail closed when the guide is
 * unavailable or the channel has no programmes. Direct playback by channel id,
 * recordings and existing links never consult this rule.
 *
 * The route fixture uses loopback Jellyfin/Dispatcharr mocks. The event clock is
 * injected through TELLYBOX_SCHEDULE_NOW so one process can prove a live
 * programme, the between-programmes gap, the group list and direct play.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	createGroupVisibility, filterChannels, filterGuide, filterScheduledHomeFeed, loadEventGroups, visibleNow
} from '../group-schedule.mjs';

const MINUTE = 60000;
const NOW = Date.parse('2026-12-06T20:00:00Z');
let originalWarn;
before(() => { originalWarn = console.warn; console.warn = () => {}; });
after(() => { console.warn = originalWarn; });

const at = minutes => new Date(NOW + minutes * MINUTE).toISOString();
const programme = (from, to, name = 'Event') => ({ StartDate: at(from), EndDate: at(to), Name: name });
const channel = (group, programmes, extra = {}) => ({
	Id: 'dispatch-live-' + (extra.id || group), Name: extra.name || group, Type: 'TvChannel',
	Group: group, programmes, ...extra
});

function withConfig(t, value) {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'event-visibility-'));
	const file = path.join(directory, 'configuration.json');
	writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return file;
}
const eventConfig = (rule = {}, extra = {}) => ({ guide: { ...extra, eventGroups: { PPV: rule } } });
const eventVisibility = (configPath, options = {}) => createGroupVisibility({ configPath, now: () => NOW, ...options });

test('a current programme keeps an event channel visible', t => {
	const visibility = eventVisibility(withConfig(t, eventConfig()));
	assert.equal(visibility.visible(channel('PPV', [programme(-60, 60)])), true);
});

test('the lookahead shows an imminent programme but not one beyond it', t => {
	const visibility = eventVisibility(withConfig(t, eventConfig({ lookaheadMinutes: 30 })));
	assert.equal(visibility.visible(channel('PPV', [programme(29, 90)])), true, '29 minutes away is inside a 30 minute lookahead');
	assert.equal(visibility.visible(channel('PPV', [programme(31, 90)])), false, '31 minutes away is outside it');
});

test('the grace window keeps a just-ended programme visible and then hides it', t => {
	const visibility = eventVisibility(withConfig(t, eventConfig({ graceMinutes: 10 })));
	assert.equal(visibility.visible(channel('PPV', [programme(-120, -9)])), true, 'ended 9 minutes ago is inside a 10 minute grace');
	assert.equal(visibility.visible(channel('PPV', [programme(-120, -11)])), false, 'ended 11 minutes ago is outside it');
});

test('an event channel with no programmes is hidden, unlike a scheduled group', t => {
	const visibility = eventVisibility(withConfig(t, eventConfig()));
	assert.equal(visibility.visible(channel('PPV', [])), false);
	assert.equal(visibility.visible(channel('PPV', undefined)), false);
	assert.equal(visibility.visible('PPV'), false, 'a bare group name cannot prove a live programme');
	assert.equal(visibility.visible(channel('Sports', [])), true, 'groups outside eventGroups are untouched');
});

test('the guide health flag fails event groups closed, even with a stale programme', t => {
	const file = withConfig(t, eventConfig());
	const stale = eventVisibility(file, { epgAvailable: false });
	assert.equal(stale.visible(channel('PPV', [programme(-60, 60)])), false);
	const healthy = eventVisibility(file, { epgAvailable: true });
	assert.equal(healthy.visible(channel('PPV', [programme(-60, 60)])), true);
});

test('an omitted guide health flag trusts programmes, while false overrides them', t => {
	const file = withConfig(t, eventConfig());
	const omitted = eventVisibility(file);
	assert.equal(omitted.visible(channel('PPV', [programme(-60, 60)])), true, 'omitted trusts a live programme');
	assert.equal(omitted.visible(channel('PPV', [])), false, 'omitted still fails closed without programmes');
	const unavailable = eventVisibility(file, { epgAvailable: false });
	assert.equal(unavailable.visible(channel('PPV', [programme(-60, 60)])), false, 'explicit false wins over a live programme');
});

test('a programme with missing or invalid dates cannot prove an event is live', t => {
	const visibility = eventVisibility(withConfig(t, eventConfig()));
	for (const broken of [
		{ StartDate: at(-60), Name: 'no end' },
		{ EndDate: at(60), Name: 'no start' },
		{ StartDate: 'not-a-date', EndDate: at(60) },
		{ StartDate: at(-60), EndDate: 'not-a-date' },
		{ StartDate: null, EndDate: null },
		{}
	]) assert.equal(visibility.visible(channel('PPV', [broken])), false, JSON.stringify(broken));
});

test('the event group logs why it hid a channel once per request', t => {
	const visibility = eventVisibility(withConfig(t, eventConfig()));
	const calls = [];
	console.warn = (...args) => calls.push(args.join(' '));
	try {
		visibility.visible(channel('PPV', []));
		visibility.visible(channel('PPV', []));
	} finally { console.warn = () => {}; }
	assert.equal(calls.length, 1, 'one request reports the same reason once');
	assert.match(calls[0], /ppv/i);
});

test('the guide drops an empty event group but keeps it while one channel is live', t => {
	const file = withConfig(t, eventConfig());
	const live = channel('PPV', [programme(-60, 60)], { id: 'ppv-live' });
	const idle = channel('PPV', [], { id: 'ppv-idle' });
	const sports = channel('Sports', [], { id: 'sports' });

	const withLive = filterGuide({ channels: [sports, live, idle], groups: ['Sports', 'PPV'], current: 0 }, eventVisibility(file));
	assert.deepEqual([...withLive.groups].sort(), ['PPV', 'Sports']);
	assert.deepEqual(withLive.channels.map(c => c.Id), ['dispatch-live-sports', 'dispatch-live-ppv-live']);

	const empty = filterGuide({ channels: [sports, idle], groups: ['Sports', 'PPV'], current: 0 }, eventVisibility(file));
	assert.deepEqual(empty.groups, ['Sports'], 'an event group with nothing on is not offered');
	assert.deepEqual(empty.channels.map(c => c.Id), ['dispatch-live-sports']);

	// A guide that carries no group list rebuilds one from the visible channels.
	const rebuilt = filterGuide({ channels: [sports, idle] }, eventVisibility(file));
	assert.deepEqual(rebuilt.groups, ['Sports']);
});

test('channel search omits event-group channels it cannot prove are live', t => {
	const visibility = eventVisibility(withConfig(t, eventConfig()));
	const input = [channel('PPV', [], { id: 'ppv-no-epg' }), channel('Sports', [], { id: 'sports' })];
	const filtered = filterChannels(input, visibility);
	assert.deepEqual(filtered.map(c => c.Id), ['dispatch-live-sports']);
	assert.equal(input.length, 2, 'the caller\'s list is not mutated');
	assert.equal(input[0].Group, 'PPV');
});

test('the Home feed drops only empty event live cards and keeps VOD rows', t => {
	const file = withConfig(t, eventConfig());
	const feed = {
		rows: [
			{ id: 'live', items: [
				channel('PPV', [], { id: 'ppv-idle' }),
				channel('PPV', [programme(-60, 60)], { id: 'ppv-live' }),
				channel('Sports', [], { id: 'sports' })
			] },
			{ id: 'films', items: [{ Id: 'local-film', Type: 'Movie', Name: 'Film' }] }
		],
		featured: [channel('PPV', [], { id: 'ppv-featured' })]
	};
	const result = filterScheduledHomeFeed(feed, eventVisibility(file));
	assert.deepEqual(result.rows.map(row => row.id), ['live', 'films']);
	assert.deepEqual(result.rows[0].items.map(item => item.Id), ['dispatch-live-ppv-live', 'dispatch-live-sports']);
	assert.deepEqual(result.rows[1].items.map(item => item.Id), ['local-film']);
	assert.equal(result.featured.length, 0);
});

test('configuration overrides the lookahead and grace, and absence disables the rule', t => {
	const wide = eventVisibility(withConfig(t, eventConfig({ lookaheadMinutes: 60, graceMinutes: 0 })));
	assert.equal(wide.visible(channel('PPV', [programme(45, 90)])), true, 'a 60 minute lookahead reaches 45 minutes');
	assert.equal(wide.visible(channel('PPV', [programme(-120, -1)])), false, 'a zero grace hides one minute after the end');

	const off = eventVisibility(withConfig(t, { guide: {} }));
	assert.equal(off.visible(channel('PPV', [])), true, 'no eventGroups means no channel is hidden');
	assert.deepEqual(loadEventGroups(withConfig(t, { guide: {} })).size, 0);

	const malformed = eventVisibility(withConfig(t, '{ not json'));
	assert.equal(malformed.visible(channel('PPV', [])), true, 'malformed configuration disables the rule');

	const badRule = eventVisibility(withConfig(t, { guide: { eventGroups: { PPV: 'tomorrow' } } }));
	assert.equal(badRule.visible(channel('PPV', [programme(-60, 60)])), true, 'a bare group value still gets the defaults');
	assert.equal(badRule.visible(channel('PPV', [])), false);
});

test('timezone boundaries do not move the decision', t => {
	const file = withConfig(t, eventConfig({ lookaheadMinutes: 0, graceMinutes: 10 }));
	const london = createGroupVisibility({ configPath: file, timeZone: 'Europe/London', now: () => Date.parse('2026-06-27T23:00:00Z') });
	const utc = createGroupVisibility({ configPath: file, timeZone: 'UTC', now: () => Date.parse('2026-06-27T23:00:00Z') });
	// A programme expressed in British Summer Time still covers 23:00Z.
	const british = channel('PPV', [{ StartDate: '2026-06-27T22:00:00+01:00', EndDate: '2026-06-28T00:30:00+01:00', Name: 'Event' }]);
	assert.equal(london.visible(british), true);
	assert.equal(utc.visible(british), true);

	// The same boundary on the other side of the grace window behaves identically.
	const ended = channel('PPV', [{ StartDate: '2026-06-27T22:00:00+01:00', EndDate: '2026-06-27T23:51:00+01:00' }]);
	assert.equal(london.visible(ended), true);
	assert.equal(utc.visible(ended), true);
	const expired = channel('PPV', [{ StartDate: '2026-06-27T19:00:00+01:00', EndDate: '2026-06-27T22:49:00+00:00' }]);
	assert.equal(london.visible(expired), false);
	assert.equal(utc.visible(expired), false);
});

test('the 3PM weekday schedule is unchanged and composes with event groups', t => {
	const saturday = Date.parse('2026-12-05T12:00:00Z');
	const sunday = Date.parse('2026-12-06T12:00:00Z');
	assert.equal(visibleNow('3PM Football', { now: saturday }), true);
	assert.equal(visibleNow('3PM Football', { now: sunday }), false);

	const file = withConfig(t, eventConfig({}, { scheduledGroups: { '3PM Football': [6] } }));
	const visibility = createGroupVisibility({ configPath: file, now: () => sunday });
	assert.equal(visibility.visible(channel('3PM Football', [])), false, 'the weekday rule still hides 3PM on Sunday');
	const live = channel('PPV', [{ StartDate: '2026-12-06T11:00:00Z', EndDate: '2026-12-06T13:00:00Z', Name: 'Event' }]);
	assert.equal(visibility.visible(live), true, 'the event rule still shows a live PPV channel');
});

const uuid = value => (0x10000000 + value).toString(16) + '-0000-4000-8000-' + String(value).padStart(12, '0');
const xmlEscape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function xmltvStamp(ms) {
	const date = new Date(ms);
	const pad = value => String(value).padStart(2, '0');
	return date.getUTCFullYear() + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate())
		+ pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + ' +0000';
}

test('the live guide, nonstop list and search follow the event rule, but direct play does not', { timeout: 90000 }, async t => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'event-visibility-route-'));
	const now = Date.now();
	const channelRow = (value, name, group, number, nonstop = false) => ({
		id: uuid(value), name, number: String(number), group, epgId: 'epg-' + value, nonstop
	});
	const ppvLive = channelRow(9401, 'PPV Live Event', 'PPV', 9001);
	const ppvIdle = channelRow(9402, 'PPV Idle Slot', 'PPV', 9002);
	const ppvNonstop = channelRow(9403, 'PPV 24/7 Test', 'PPV', 9003, true);
	const sports = channelRow(9450, 'Sports One', 'Sports', 650);
	const sportsNonstop = channelRow(9451, 'Sports 24/7 Test', 'Sports', 651, true);
	const lineup = [ppvLive, ppvIdle, ppvNonstop, sports, sportsNonstop];

	let origin = '';
	const dispatcharr = http.createServer((request, response) => {
		const url = new URL(request.url, origin);
		if (url.pathname === '/output/m3u') {
			const text = ['#EXTM3U', ...lineup.map(item => '#EXTINF:-1 tvg-id="' + item.epgId
				+ '" tvg-chno="' + item.number + '" group-title="' + item.group + '",' + item.name
				+ '\n' + origin + '/proxy/ts/stream/' + item.id)].join('\n');
			response.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
			return response.end(text);
		}
		if (url.pathname === '/output/epg') {
			const visible = lineup.filter(item => !item.nonstop);
			const body = '<?xml version="1.0" encoding="UTF-8"?><tv>'
				+ visible.map(item => '<channel id="' + item.epgId + '"><display-name>' + xmlEscape(item.name) + '</display-name></channel>').join('')
				+ [ppvLive, sports].map(item => '<programme start="' + xmltvStamp(now - 3600000) + '" stop="' + xmltvStamp(now + 3600000)
					+ '" channel="' + item.epgId + '"><title>' + xmlEscape(item.name) + '</title><desc>Fixture</desc></programme>').join('')
				+ '</tv>';
			response.writeHead(200, { 'Content-Type': 'application/xml' });
			return response.end(body);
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
		TELLYBOX_CONFIGURATION_PATH: path.join(directory, 'configuration.json'),
		TELLYBOX_SCHEDULE_NOW: String(now)
	});
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'fixture', token: 'fixture-only' }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'fixture-only' }));
	writeFileSync(path.join(directory, 'configuration.json'), JSON.stringify(eventConfig({ lookaheadMinutes: 30, graceMinutes: 10 })));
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

	const getJson = async route => {
		const response = await fetch(base + route);
		const body = await response.json();
		assert.equal(response.status, 200, route + ': ' + JSON.stringify(body));
		return body;
	};
	const ppvGuide = body => body.channels.filter(item => item.Group === 'PPV');

	// A current programme keeps the live slot; the empty slot is hidden and the
	// nonstop PPV card has no guide, so both fail closed. Sports is untouched.
	const guide = await getJson('/api/web/live-guide');
	assert.deepEqual(ppvGuide(guide).map(item => item.Name), ['PPV Live Event']);
	assert.deepEqual([...guide.groups].sort(), ['PPV', 'Sports']);
	assert.equal(guide.channels.filter(item => item.Group === 'Sports').length, 1);

	const nonstop = await getJson('/api/dispatcharr/channels');
	assert.deepEqual([...nonstop.groups].sort(), ['Sports']);
	assert.ok(nonstop.items.some(item => item.Name === 'Sports 24/7 Test'));
	assert.equal(nonstop.items.some(item => /PPV/.test(item.Name)), false, 'a PPV card without a guide never reaches the nonstop list');

	const ppvSearch = await getJson('/api/search?q=PPV&scope=channels');
	assert.equal(ppvSearch.total, 0, 'search cannot prove a PPV channel is live, so it omits it');
	const sportsSearch = await getJson('/api/search?q=Sports&scope=channels');
	assert.ok(sportsSearch.total >= 1, 'an ordinary group is still searchable');

	// Direct playback by id is not gated by the display rule.
	const play = await fetch(base + '/api/play', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ id: 'dispatch-live-' + ppvLive.id })
	});
	const played = await play.json();
	assert.notEqual(play.status, 404, JSON.stringify(played));
	assert.notEqual(played.error, 'This channel is no longer in Dispatcharr.');

	// Past the end plus grace the event channel and its group disappear.
	process.env.TELLYBOX_SCHEDULE_NOW = String(now + 2 * 3600000);
	const later = await getJson('/api/web/live-guide');
	assert.equal(ppvGuide(later).length, 0);
	assert.deepEqual(later.groups, ['Sports']);

	// ...and direct playback still resolves the now-hidden channel id.
	const replay = await fetch(base + '/api/play', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ id: 'dispatch-live-' + ppvLive.id })
	});
	const replayed = await replay.json();
	assert.notEqual(replay.status, 404, JSON.stringify(replayed));
	assert.notEqual(replayed.error, 'This channel is no longer in Dispatcharr.');
});
