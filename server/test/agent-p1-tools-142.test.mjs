// P1 agent tools: guide_now, recordings_status, account_expiry, requests_status
// q filter and playback_diagnose refusal evidence. Read-only, no deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentTools } from '../agent-tools.mjs';
import { VIEWER_RULES } from '../agent-gateway.mjs';
import { createGroupVisibility, filterGuide } from '../group-schedule.mjs';

const NOW = Date.parse('2026-12-06T20:00:00Z');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = ms => new Date(ms).toISOString();

const CHANNELS = [
	{
		Id: 'dispatch-live-1', Name: 'BBC One', ChannelNumber: '1', Group: 'Entertainment',
		programmes: [
			{ Name: 'Earlier Show', StartDate: iso(NOW - 2 * HOUR), EndDate: iso(NOW - HOUR) },
			{ Name: 'Evening News', StartDate: iso(NOW - HOUR), EndDate: iso(NOW + HOUR) },
			{ Name: 'Match of the Day', StartDate: iso(NOW + HOUR), EndDate: iso(NOW + 2 * HOUR) }
		]
	},
	{
		Id: 'dispatch-live-2', Name: 'BBC Two', ChannelNumber: '2', Group: 'Entertainment',
		programmes: [
			{ Name: 'To Be Announced', StartDate: iso(NOW - 30 * 60_000), EndDate: iso(NOW + 30 * 60_000) }
		]
	},
	{
		Id: 'dispatch-live-3', Name: 'Sky Sports', ChannelNumber: '401', Group: 'Sport',
		programmes: [
			{ Name: 'Live Football', StartDate: iso(NOW + 2 * HOUR), EndDate: iso(NOW + 4 * HOUR) }
		]
	}
];

const OVERVIEW_SECRET = 'RAW-OVERVIEW-SECRET-' + 'untrusted upstream description '.repeat(40);
const RECORDINGS = [
	{
		Id: 'dispatch-recording-1', RecordingId: 987654321, Name: 'Match of the Day', ChannelName: 'BBC One',
		ChannelId: 424242, ChannelUuid: 'channel-uuid-secret-142', Artwork: 'http://dispatcharr.local/api/channels/secret-uuid/image',
		Overview: OVERVIEW_SECRET, State: 'completed', Playable: true,
		ProgrammeStart: iso(NOW - 6 * HOUR), ProgrammeEnd: iso(NOW - 4 * HOUR)
	},
	{ Id: 'dispatch-recording-2', Name: 'Evening News', ChannelName: 'BBC One', State: 'failed', Playable: false, ProgrammeStart: iso(NOW - 3 * HOUR), ProgrammeEnd: iso(NOW - 2 * HOUR) },
	{ Id: 'dispatch-recording-3', Name: 'Fixture Film', ChannelName: 'BBC Two', State: 'scheduled', Playable: false, ProgrammeStart: iso(NOW + 3 * HOUR), ProgrammeEnd: iso(NOW + 5 * HOUR) },
	{ Id: 'dispatch-recording-4', Name: 'Live Cricket', ChannelName: 'Sky Sports', State: 'recording', Playable: false, ProgrammeStart: iso(NOW - HOUR), ProgrammeEnd: iso(NOW + 2 * HOUR) },
	{ Id: 'dispatch-recording-5', Name: 'Cancelled Show', ChannelName: 'BBC Two', State: 'cancelled', Playable: false, ProgrammeStart: iso(NOW + 6 * HOUR), ProgrammeEnd: iso(NOW + 7 * HOUR) },
	{ Id: 'dispatch-recording-6', Name: 'Processing Show', ChannelName: 'BBC Two', State: 'processing', Playable: false, ProgrammeStart: iso(NOW - 2 * HOUR), ProgrammeEnd: iso(NOW - HOUR) }
];

const RECENT = [
	{ time: NOW - 60_000, type: 'play_failed', personName: 'Alice', deviceName: 'Bedroom TV', reason: 'channel_unavailable', category: 'channel_open_refused', itemId: 'dispatch-live-secret-uuid' },
	{ time: NOW - 120_000, type: 'play_failed', personName: 'Alice', deviceName: 'Bedroom TV', reason: 'provider_refused', category: 'channel_open_refused', itemId: 'dispatch-live-secret-uuid' },
	{ time: NOW - 180_000, type: 'play_failed', personName: 'Bob', deviceName: 'Kitchen TV', reason: 'capacity', category: 'capacity' },
	{ time: NOW - 240_000, type: 'playback', personName: 'Alice', deviceName: 'Bedroom TV', title: 'Fixture Film', state: 'playing', position: 300 }
];

function fixture(t, overrides = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-p1-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'test-key' }));
	writeFileSync(path.join(directory, 'people.json'), JSON.stringify({
		users: {
			u1: { id: 'u1', name: 'Alice', status: 'approved', owner: true, expiry: NOW + 10 * DAY, email: 'alice@example.test' },
			u2: { id: 'u2', name: 'Bob', status: 'approved', expiry: NOW + 2 * DAY, email: 'bob@example.test' },
			u3: { id: 'u3', name: 'Carol', status: 'approved', expiry: NOW - 3 * DAY, email: 'carol@example.test' },
			u4: { id: 'u4', name: 'dave@example.test', status: 'pending', expiry: NOW + 5 * DAY, email: 'dave@example.test' },
			u5: { id: 'u5', name: 'Frank', status: 'approved', expiry: null, email: 'frank@example.test' }
		}
	}));
	const calls = [];
	const tools = createAgentTools({
		version: '0.26.91',
		authDirectory: directory,
		clock: () => NOW,
		jelly: async route => {
			calls.push(['jelly', route]);
			return route === '/Sessions' || route === '/Users' ? [] : {};
		},
		seerr: {
			requests: async page => {
				const pages = {
					1: [{ id: 11, title: 'Fixture Film', type: 'movie', statusLabel: 'Requested' }],
					2: [
						{ id: 12, title: 'Fixture Show', type: 'tv', statusLabel: 'Available' },
						{ id: 13, title: 'Another Title', type: 'movie', statusLabel: 'Requested' }
					]
				};
				return { page, pages: 2, total: 3, items: pages[page] || [] };
			}
		},
		seerrConfigured: true,
		qbittorrent: { status: () => ({ configured: false }), list: async () => ({ configured: false }) },
		dispatcharr: { status: () => ({ connected: false }), channels: async () => [], read: async () => [] },
		guide: async () => ({ available: true, stale: false, fetchedAt: NOW, channels: CHANNELS }),
		recordings: { list: async () => RECORDINGS },
		activity: { snapshot: () => ({ active: [], recent: RECENT }) },
		uploadLimit: { status: () => ({ mbps: 50 }) },
		relayStatus: async () => ({ connected: true }),
		mediaRoot: '/definitely-not-a-real-root',
		...overrides
	});
	return { tools, directory, calls };
}

test('guide_now returns now and next titles, times, group and channel filters', async t => {
	const { tools } = fixture(t);
	assert.ok(tools.names.includes('guide_now'));
	const result = await tools.call('guide_now', {});
	assert.equal(result.available, true);
	assert.equal(result.stale, false);
	assert.equal(result.fetchedAt, NOW);
	assert.deepEqual(result.rows.map(row => row.channel), ['BBC One', 'BBC Two']);
	assert.deepEqual(result.rows[0].now, { title: 'Evening News', start: iso(NOW - HOUR), end: iso(NOW + HOUR) });
	assert.deepEqual(result.rows[0].next, { title: 'Match of the Day', start: iso(NOW + HOUR), end: iso(NOW + 2 * HOUR) });
	assert.equal(result.rows[1].now.placeholder, true);
	assert.deepEqual(result.rows[1].next, null);

	const byName = await tools.call('guide_now', { channel: 'bbc one' });
	assert.equal(byName.rows.length, 1);
	assert.equal(byName.rows[0].number, '1');
	assert.equal(byName.rows[0].group, 'Entertainment');

	const byNumber = await tools.call('guide_now', { channel: '401' });
	assert.equal(byNumber.rows.length, 1);
	assert.equal(byNumber.rows[0].now, null, 'a channel with no current listing is shown when named');
	assert.deepEqual(byNumber.rows[0].next, { title: 'Live Football', start: iso(NOW + 2 * HOUR), end: iso(NOW + 4 * HOUR) });

	const byGroup = await tools.call('guide_now', { group: 'Sport' });
	assert.deepEqual(byGroup.rows, [], 'an unfiltered "now" list omits channels with nothing on');

	const capped = await tools.call('guide_now', { limit: 1 });
	assert.equal(capped.rows.length, 1);
	assert.equal(capped.hasMore, true);
});

test('guide_now passes stale and unavailable through without inventing listings', async t => {
	const stale = fixture(t, { guide: async () => ({ available: true, stale: true, fetchedAt: NOW - 5 * HOUR, channels: CHANNELS }) });
	const staleResult = await stale.tools.call('guide_now', {});
	assert.equal(staleResult.stale, true);
	assert.equal(staleResult.available, true);
	assert.equal(staleResult.fetchedAt, NOW - 5 * HOUR);
	assert.deepEqual(staleResult.rows, [], 'stale listings are withheld, not presented as current');
	assert.equal(staleResult.hasMore, false);

	const unavailable = fixture(t, { guide: async () => ({ available: false, stale: true, fetchedAt: NOW - DAY, channels: CHANNELS }) });
	const unavailableResult = await unavailable.tools.call('guide_now', {});
	assert.equal(unavailableResult.available, false);
	assert.equal(unavailableResult.stale, true);
	assert.deepEqual(unavailableResult.rows, []);
	assert.equal(unavailableResult.hasMore, false);

	const missing = fixture(t, { guide: undefined });
	const missingResult = await missing.tools.call('guide_now', { channel: 'BBC One' });
	assert.equal(missingResult.available, false);
	assert.deepEqual(missingResult.rows, []);

	const broken = fixture(t, { guide: async () => { throw new Error('upstream http://secret'); } });
	const brokenResult = await broken.tools.call('guide_now', {});
	assert.equal(brokenResult.available, false);
	assert.deepEqual(brokenResult.rows, []);
	assert.equal(JSON.stringify(brokenResult).includes('secret'), false);
});

test('guide_now follows the display schedule for 3PM Football', async t => {
	const SATURDAY = Date.parse('2026-12-05T20:00:00Z');
	const SUNDAY = Date.parse('2026-12-06T20:00:00Z');
	const channelsAt = now => [
		{ Name: 'BBC One', ChannelNumber: '1', Group: 'Entertainment', programmes: [
			{ Name: 'Evening News', StartDate: iso(now - HOUR), EndDate: iso(now + HOUR) }
		] },
		{ Name: '3PM 1', ChannelNumber: '660', Group: '3PM Football', programmes: [
			{ Name: 'Live Football', StartDate: iso(now - HOUR), EndDate: iso(now + HOUR) }
		] }
	];
	const guideAt = now => filterGuide(
		{ available: true, stale: false, fetchedAt: now, channels: channelsAt(now) },
		createGroupVisibility({ now })
	);

	const saturday = fixture(t, { clock: () => SATURDAY, guide: async () => guideAt(SATURDAY) });
	const saturdayResult = await saturday.tools.call('guide_now', {});
	assert.ok(saturdayResult.rows.some(row => row.channel === '3PM 1'), '3PM Football is on the guide on Saturday');

	const sunday = fixture(t, { clock: () => SUNDAY, guide: async () => guideAt(SUNDAY) });
	const sundayResult = await sunday.tools.call('guide_now', {});
	assert.equal(sundayResult.rows.some(row => row.channel === '3PM 1'), false, '3PM Football is hidden on Sunday');
	assert.ok(sundayResult.rows.some(row => row.channel === 'BBC One'));

	const named = await sunday.tools.call('guide_now', { channel: '3PM 1' });
	assert.deepEqual(named.rows, []);
	assert.match(named.reason, /not on the guide right now/i);
	assert.doesNotMatch(named.reason, /does not exist|not found/i, 'a hidden channel is not a missing channel');
});

function writeGuideConfig(t, guide) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-guide-config-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'configuration.json');
	writeFileSync(file, JSON.stringify({ guide }));
	return file;
}

test('guide_now follows the canonical event-group boundaries', async t => {
	const configPath = writeGuideConfig(t, { eventGroups: { PPV: {} } });
	const at = minutes => iso(NOW + minutes * 60_000);
	const channels = [
		{ Name: 'Ended Five Ago', ChannelNumber: '700', Group: 'PPV', programmes: [
			{ Name: 'Just Ended', StartDate: at(-65), EndDate: at(-5) }
		] },
		{ Name: 'Forty Five Away', ChannelNumber: '701', Group: 'PPV', programmes: [
			{ Name: 'Too Far', StartDate: at(45), EndDate: at(90) }
		] },
		{ Name: 'Live Event', ChannelNumber: '702', Group: 'PPV', programmes: [
			{ Name: 'On Now', StartDate: at(-30), EndDate: at(30) }
		] }
	];
	const guideFor = epgAvailable => filterGuide(
		{ available: true, stale: false, fetchedAt: NOW, channels },
		createGroupVisibility({ configPath, now: NOW, epgAvailable })
	);
	const { tools } = fixture(t, { guide: async () => guideFor(true) });

	const all = await tools.call('guide_now', {});
	const names = all.rows.map(row => row.channel);
	assert.ok(names.includes('Live Event'), 'a live event is shown');
	assert.equal(names.includes('Forty Five Away'), false, '45 minutes is outside the 30-minute lookahead');
	assert.equal(names.includes('Ended Five Ago'), false, 'an ended event has no current listing');

	const ended = await tools.call('guide_now', { channel: 'Ended Five Ago' });
	assert.equal(ended.rows.length, 1, 'a just-ended event stays visible inside the 10-minute grace');
	assert.equal(ended.rows[0].now, null);

	const far = await tools.call('guide_now', { channel: 'Forty Five Away' });
	assert.deepEqual(far.rows, []);
	assert.match(far.reason, /not on the guide right now/i);

	const live = await tools.call('guide_now', { channel: 'Live Event' });
	assert.equal(live.rows.length, 1);
	assert.equal(live.rows[0].now.title, 'On Now');

	// The canonical rule fails closed when the guide health flag is false,
	// even though the data object still carries programmes.
	const offline = fixture(t, { guide: async () => guideFor(false) });
	const hidden = await offline.tools.call('guide_now', { channel: 'Live Event' });
	assert.deepEqual(hidden.rows, []);
	assert.match(hidden.reason, /not on the guide right now/i);
});

test('guide_now hides nothing when no eventGroups config exists', async t => {
	const configPath = writeGuideConfig(t, { scheduledGroups: { '3PM Football': [6] } });
	const channels = [{ Name: 'PPV Empty', ChannelNumber: '710', Group: 'PPV', programmes: [] }];
	const { tools } = fixture(t, {
		guide: async () => filterGuide(
			{ available: true, stale: false, fetchedAt: NOW, channels },
			createGroupVisibility({ configPath, now: NOW })
		)
	});
	const result = await tools.call('guide_now', { channel: 'PPV Empty' });
	assert.equal(result.rows.length, 1, 'without eventGroups configuration the channel is not hidden');
	assert.equal(result.rows[0].now, null);
});

test('the agent guide uses the canonical event rule with no duplicate filter', () => {
	const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
	assert.match(server, /const g = await dispatcharrGuide\(\);/);
	assert.match(server, /filterGuide\(g, displayVisibility\(\{ epgAvailable: g\?\.available !== false \}\)\)/);

	const schedule = readFileSync(new URL('../group-schedule.mjs', import.meta.url), 'utf8');
	assert.match(schedule, /DEFAULT_EVENT_LOOKAHEAD_MINUTES = 30/);
	assert.match(schedule, /DEFAULT_EVENT_GRACE_MINUTES = 10/);
	for (const marker of ['EVENT_IMMINENT_MS', 'filterEventChannels']) {
		assert.equal(schedule.includes(marker), false, marker + ' must not be duplicated');
	}
	assert.doesNotMatch(schedule, /const EVENT_GROUP\b/);
});

test('recordings_status counts states, names failures and labels a partial page', async t => {
	const { tools } = fixture(t);
	assert.ok(tools.names.includes('recordings_status'));
	const result = await tools.call('recordings_status', {});
	assert.deepEqual(result.counts, { scheduled: 1, recording: 1, completed: 1, failed: 1, cancelled: 1 });
	assert.equal(result.total, 6);
	assert.equal(result.rows.length, 6);
	assert.equal(result.hasMore, false);
	assert.deepEqual(result.failed, ['Evening News']);
	const completed = result.rows.find(row => row.name === 'Match of the Day');
	assert.equal(completed.channel, 'BBC One');
	assert.equal(completed.state, 'completed');
	assert.equal(completed.playable, true);
	assert.equal(completed.programmeStart, iso(NOW - 6 * HOUR));
	assert.equal(completed.programmeEnd, iso(NOW - 4 * HOUR));
	// The real recordingView carries identifiers, artwork and a raw overview;
	// none of them may reach the agent.
	const text = JSON.stringify(result);
	for (const hidden of ['dispatch-recording-', '987654321', '424242', 'channel-uuid-secret-142', 'http://dispatcharr.local', 'RAW-OVERVIEW-SECRET']) {
		assert.equal(text.includes(hidden), false, hidden + ' must not appear in recordings_status');
	}
	for (const field of ['RecordingId', 'ChannelId', 'ChannelUuid', 'Artwork', 'Overview']) {
		assert.equal(field in completed, false, field + ' must not be projected');
	}

	const failed = await tools.call('recordings_status', { state: 'failed' });
	assert.equal(failed.rows.length, 1);
	assert.equal(failed.rows[0].name, 'Evening News');
	assert.equal(failed.rows[0].playable, false);
	assert.equal(failed.counts.completed, 1, 'counts stay whole-list when a state is filtered');

	const partial = await tools.call('recordings_status', { limit: 2 });
	assert.equal(partial.rows.length, 2);
	assert.equal(partial.hasMore, true);
	assert.equal(partial.shown, 2);
	assert.equal(partial.total, 6);
});

test('recordings_status is configured off when the recordings read is unavailable', async t => {
	const throwing = fixture(t, { recordings: { list: async () => { throw new Error('Dispatcharr request failed'); } } });
	assert.deepEqual(await throwing.tools.call('recordings_status', {}), { configured: false });

	const missing = fixture(t, { recordings: undefined });
	assert.deepEqual(await missing.tools.call('recordings_status', {}), { configured: false });
});

test('account_expiry lists named accounts soonest, counts unnamed, and never leaks emails', async t => {
	const { tools } = fixture(t);
	const result = await tools.call('account_expiry', {});
	assert.equal(result.expiredCount, 1);
	assert.equal(result.soonCount, 3);
	assert.equal(result.unnamed, 1);
	assert.equal(result.expiringTotal, 4, 'accounts without an expiry are not counted as expiring');
	assert.equal(result.rowsTruncated, false);
	assert.deepEqual(result.rows.map(row => row.name), ['Bob', 'Alice']);
	assert.deepEqual(result.rows[0], { name: 'Bob', role: 'member', expires: iso(NOW + 2 * DAY), daysLeft: 2, expired: false });
	assert.equal(result.rows[1].role, 'owner');
	assert.equal(result.rows[1].daysLeft, 10);

	const expired = await tools.call('account_expiry', { includeExpired: true });
	assert.deepEqual(expired.rows.map(row => row.name), ['Carol', 'Bob', 'Alice']);
	assert.equal(expired.rows[0].expired, true);
	assert.equal(expired.rows[0].daysLeft, -3);

	const soon = await tools.call('account_expiry', { soon: 1 });
	assert.deepEqual(soon.rows, []);
	assert.equal(soon.soonCount, 0);
	assert.equal(soon.expiredCount, 1);

	const text = JSON.stringify({ result, expired, soon });
	for (const hidden of ['alice@example.test', 'bob@example.test', 'dave@example.test', 'carol@example.test', 'frank@example.test', 'u1', 'u2', 'http://', '192.168.']) {
		assert.equal(text.includes(hidden), false, hidden + ' must not appear in account_expiry');
	}
	assert.ok(tools.definitions.some(tool => tool.name === 'account_expiry'));
});

test('account_expiry is configured off without a people file', async t => {
	const { tools, directory } = fixture(t);
	rmSync(path.join(directory, 'people.json'));
	assert.deepEqual(await tools.call('account_expiry', {}), { configured: false });
});

test('account_expiry is denied to family and allowed to admin', async t => {
	const generic = VIEWER_RULES.findIndex(rule => rule.action === 'tellybox_*' && rule.effect === 'allow');
	assert.ok(generic >= 0);
	const deny = VIEWER_RULES.findIndex(rule => rule.action === 'tellybox_account_expiry' && rule.effect === 'deny');
	assert.ok(deny > generic, 'the expiry deny must follow the generic allow');
	for (const name of ['tellybox_guide_now', 'tellybox_recordings_status', 'tellybox_requests_status']) {
		assert.equal(VIEWER_RULES.some(rule => rule.action === name && rule.effect === 'deny'), false, name + ' must stay readable');
	}

	const config = JSON.parse(readFileSync(new URL('../../deploy/agent/opencode.json', import.meta.url), 'utf8'));
	const family = config.agents.family.permissions;
	assert.ok(family.some(rule => rule.action === 'tellybox_account_expiry' && rule.effect === 'deny'));
	for (const name of ['tellybox_guide_now', 'tellybox_recordings_status', 'tellybox_account_expiry', 'tellybox_requests_status', 'tellybox_playback_diagnose']) {
		assert.equal((config.agents.admin.permissions || []).some(rule => rule.action === name && rule.effect === 'deny'), false, name + ' must not be denied to admin');
	}

	// Every new tool answers for an admin caller.
	const { tools } = fixture(t);
	for (const [name, args] of [['guide_now', {}], ['recordings_status', {}], ['account_expiry', {}], ['requests_status', { q: 'fixture' }]]) {
		const result = await tools.call(name, args);
		assert.notEqual(result.ok, false, name);
		assert.notEqual(result.configured, false, name);
	}
});

test('requests_status q matches titles across the pages already read and keeps totals', async t => {
	const { tools } = fixture(t);
	const result = await tools.call('requests_status', { q: 'fixture' });
	assert.equal(result.q, 'fixture');
	assert.equal(result.matched, 2);
	assert.deepEqual(result.rows.map(row => row.title), ['Fixture Film', 'Fixture Show']);
	assert.equal(result.rows[0].statusLabel, 'Requested');
	assert.equal(result.rows[1].statusLabel, 'Available');
	assert.equal(result.totals.requests, 3);
	assert.equal(result.totals.total, 3);
	assert.equal(result.totals.byStatus.Requested, 2);
	assert.equal(result.totals.byStatus.Available, 1);
	assert.equal(result.totals.pagesRead, 2);

	const none = await tools.call('requests_status', { q: 'not a real title' });
	assert.deepEqual(none.rows, []);
	assert.equal(none.matched, 0);
	assert.equal(none.totals.requests, 3, 'totals stay whole-catalogue');

	const unfiltered = await tools.call('requests_status', {});
	assert.equal(unfiltered.rows.length, 1);
	assert.equal('q' in unfiltered, false);
});

test('playback_diagnose surfaces play_failed reason and category evidence', async t => {
	const { tools } = fixture(t);
	const result = await tools.call('playback_diagnose', { query: 'alice', sampleMs: 0 });
	assert.equal(result.count, 0, 'no live session in this fixture');
	const failures = result.recent.filter(row => row.type === 'play_failed');
	assert.equal(failures.length, 2);
	assert.equal(failures[0].reason, 'channel_unavailable');
	assert.equal(failures[0].category, 'channel_open_refused');
	assert.equal(failures[1].reason, 'provider_refused');
	assert.deepEqual(result.failures, { count: 3, byCategory: { channel_open_refused: 2, capacity: 1 } });
	assert.ok(result.recent.some(row => row.type === 'playback' && row.title === 'Fixture Film'));
	const text = JSON.stringify(result);
	assert.equal(text.includes('dispatch-live-secret-uuid'), false, 'refusal channel ids never leave the server');
	assert.equal(text.includes('192.168.'), false);
});
