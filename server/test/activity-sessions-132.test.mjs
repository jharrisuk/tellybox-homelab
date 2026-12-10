import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { createActivity } from '../activity.mjs';
import { installAuth } from '../auth.mjs';

/* Release 132: the Activity log can fold one connection's records into one
 * row. Grouping is opt-in (`group=sessions`); the default response keeps the
 * raw, newest-first records that push, favourites and app-access consume. */

const alice = 'a'.repeat(32);
const item = { Id: 'episode-132', Name: 'Pilot', SeriesName: 'Example', Type: 'Episode',
	SeriesId: 'series-132', RunTimeTicks: 3600 * 1e7 };

function activityFixture(t) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-activity-sessions-132-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

const readEvents = directory => JSON.parse(readFileSync(path.join(directory, 'activity.json'), 'utf8'));

test('begin stamps the connection key and watch_started inherits it', t => {
	const directory = activityFixture(t);
	const activity = createActivity(directory);
	activity.begin('session-live', { personId: alice, personName: 'Alice', local: false }, item);
	activity.update('session-live', { heartbeat: true, state: 'playing', position: 12 });
	activity.flush();

	const events = readEvents(directory);
	const playback = events.find(entry => entry.type === 'playback');
	const started = events.find(entry => entry.type === 'watch_started');
	assert.equal(playback.sessionId, 'session-live');
	assert.notEqual(playback.id, 'session-live', 'the persisted event keeps its own id');
	assert.ok(started, 'the first playing heartbeat records watch_started');
	assert.equal(started.sessionId, 'session-live', 'the frozen snapshot inherits the connection key');
	assert.notEqual(started.id, playback.id, 'watch_started is its own record');
});

test('group=sessions returns one row per connection with ended precedence and session paging', t => {
	const directory = activityFixture(t);
	const now = Date.now();
	const event = (id, type, time, overrides = {}) => ({ id, type, personId: alice, personName: 'Alice',
		local: false, browser: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', time, updated: time, ...overrides });
	writeFileSync(path.join(directory, 'activity.json'), JSON.stringify([
		event('old-playback', 'playback', now - 5 * 3600000, { title: 'Old film', itemId: 'old-film', state: 'ended', position: 100 }),
		event('login-one', 'login_success', now - 4 * 3600000),
		// Two records for one key: the ended record is authoritative even though
		// the newer record still claims to be playing.
		event('duplicate-ended', 'playback', now - 3 * 3600000, { sessionId: 'duplicate', title: 'Duplicate', itemId: 'duplicate', state: 'ended', position: 50 }),
		event('duplicate-playing', 'playback', now - 2 * 3600000, { sessionId: 'duplicate', title: 'Duplicate', itemId: 'duplicate', state: 'playing', position: 40 }),
		event('gone-playback', 'playback', now - 3600000, { sessionId: 'gone', title: 'Gone', itemId: 'gone-film', state: 'playing', position: 30 })
	]));

	const activity = createActivity(directory);
	activity.begin('session-live', { personId: alice, personName: 'Alice' }, item);
	activity.update('session-live', { heartbeat: true, state: 'playing', position: 15 });

	const events = readEvents(directory);
	const livePlayback = events.find(entry => entry.type === 'playback' && entry.sessionId === 'session-live');
	const liveStarted = events.find(entry => entry.type === 'watch_started');
	assert.ok(livePlayback && liveStarted);

	const plain = activity.snapshot();
	assert.equal(plain.recent.length, 7, 'the default response is still one record per event');
	assert.equal(plain.page.total, 7);
	assert.ok(plain.recent.some(entry => entry.type === 'watch_started' && entry.sessionId === 'session-live'),
		'raw consumers still see watch_started');
	assert.ok(!('startedAt' in plain.recent.find(entry => entry.type === 'playback' && entry.sessionId === 'session-live')));

	const grouped = activity.snapshot({ group: 'sessions' });
	assert.equal(grouped.recent.length, 5, 'seven records fold into five rows');
	assert.equal(grouped.page.total, 5, 'paging describes sessions, not events');
	assert.equal(grouped.page.hasMore, false);

	const bySession = new Map(grouped.recent.map(entry => [entry.sessionId || entry.id, entry]));
	const liveRow = bySession.get('session-live');
	assert.equal(liveRow.sessionId, 'session-live');
	assert.equal(liveRow.title, 'Example · Pilot');
	assert.equal(liveRow.state, 'playing');
	assert.equal(liveRow.startedAt, liveStarted.time, 'startedAt comes from watch_started');
	assert.ok(liveRow.updated >= livePlayback.updated, 'row updated reflects the latest heartbeat');
	assert.equal(liveRow.time, livePlayback.time, 'row time is the session start');
	assert.equal(liveRow.itemId, 'episode-132');

	assert.equal(bySession.get('duplicate').state, 'ended', 'ended wins over a newer duplicate record');
	assert.equal(bySession.get('duplicate').startedAt, null);
	assert.equal(bySession.get('gone').state, 'inactive', 'a session with no live entry is inactive');
	const oldRow = grouped.recent.find(entry => entry.title === 'Old film');
	assert.ok(oldRow, 'the legacy record is still present');
	assert.ok(oldRow.sessionId.startsWith('legacy:'), 'an old record gets a derived connection key');
	assert.equal(oldRow.startedAt, null);

	const loginRow = grouped.recent.find(entry => entry.type === 'login_success');
	assert.ok(loginRow, 'non-session records pass through');
	assert.equal(loginRow.id, 'login-one');
	assert.ok(!('sessionId' in loginRow), 'pass-through records are unchanged');

	const times = grouped.recent.map(entry => entry.time);
	assert.deepEqual(times, [...times].sort((left, right) => right - left), 'rows stay newest first');

	const firstPage = activity.snapshot({ group: 'sessions', recentLimit: 2 });
	assert.equal(firstPage.recent.length, 2);
	assert.equal(firstPage.page.total, 5);
	assert.equal(firstPage.page.hasMore, true);
	const lastPage = activity.snapshot({ group: 'sessions', recentLimit: 2, recentOffset: 4 });
	assert.equal(lastPage.recent.length, 1);
	assert.equal(lastPage.page.hasMore, false);

	const playbackOnly = activity.snapshot({ group: 'sessions', type: 'playback' });
	assert.equal(playbackOnly.page.total, 4, 'filters apply before grouping');
	assert.ok(playbackOnly.recent.every(entry => entry.type === 'playback'));
});

test('old records with distinct titles keep one row each', t => {
	const directory = activityFixture(t);
	const now = Date.now();
	writeFileSync(path.join(directory, 'activity.json'), JSON.stringify([
		{ id: 'legacy-a', type: 'playback', title: 'Legacy A', itemId: 'a', state: 'ended', time: now - 60000, updated: now - 60000 },
		{ id: 'legacy-b', type: 'playback', title: 'Legacy B', itemId: 'b', state: 'ended', time: now - 120000, updated: now - 120000 }
	]));
	const activity = createActivity(directory);
	const grouped = activity.snapshot({ group: 'sessions' });
	assert.equal(grouped.recent.length, 2);
	assert.equal(grouped.page.total, 2);
	const keys = grouped.recent.map(entry => entry.sessionId);
	assert.equal(new Set(keys).size, 2);
	assert.ok(keys.every(key => typeof key === 'string' && key.startsWith('legacy:')));
});

test('pre-deploy history folds an un-stamped watch_started and playback into one session', t => {
	const directory = activityFixture(t);
	const now = Date.now();
	const identity = { personId: alice, personName: 'Alice', local: true, home: true,
		browser: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' };
	const started = now - 2 * 3600000;
	const ended = now - 3600000;
	writeFileSync(path.join(directory, 'activity.json'), JSON.stringify([
		// Both written before d671fdc: no sessionId on either record.
		{ id: 'pre-watch-start', type: 'watch_started', title: 'Old film', itemId: 'old-film',
			state: 'requested', time: started, updated: started, ...identity },
		{ id: 'pre-playback-end', type: 'playback', title: 'Old film', itemId: 'old-film',
			state: 'ended', position: 1000, duration: 3600, time: started + 60000, updated: ended, ...identity },
		// Same title/identity/device eight hours earlier: a separate rewatch.
		{ id: 'pre-rewatch-end', type: 'playback', title: 'Old film', itemId: 'old-film',
			state: 'ended', position: 900, duration: 3600, time: now - 10 * 3600000, updated: now - 9 * 3600000, ...identity }
	]));
	const activity = createActivity(directory);
	const plain = activity.snapshot();
	assert.equal(plain.recent.length, 3, 'the default feed is still one record per event');
	assert.equal(plain.page.total, 3);
	assert.ok(!plain.recent.some(entry => 'startedAt' in entry), 'the default feed has no grouped fields');
	assert.deepEqual(plain.recent.map(entry => entry.id).sort(), ['pre-playback-end', 'pre-rewatch-end', 'pre-watch-start']);

	const grouped = activity.snapshot({ group: 'sessions' });
	assert.equal(grouped.recent.length, 2, 'the pre-deploy pair folds; the 8h rewatch stays separate');
	assert.equal(grouped.page.total, 2);
	const merged = grouped.recent.find(entry => entry.time > now - 3 * 3600000);
	assert.ok(merged, 'the recent pair is one row');
	assert.ok(merged.sessionId.startsWith('legacy:'), 'the derived connection key is used');
	assert.equal(merged.startedAt, started, 'startedAt comes from the old watch_started snapshot');
	assert.equal(merged.state, 'ended');
	assert.equal(merged.updated, ended, 'the row keeps the last activity');
	assert.equal(merged.title, 'Old film');
	const rewatch = grouped.recent.find(entry => entry.id === 'pre-rewatch-end');
	assert.ok(rewatch);
	assert.notEqual(rewatch.sessionId, merged.sessionId, 'the six-hour gap starts a new derived session');
});

test('the Activity API forwards only the sessions grouping', async t => {
	const directory = activityFixture(t);
	const app = express();
	app.use(express.json());
	const local = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
	t.after(() => { local.closeAllConnections(); local.close(); });
	const audit = createActivity(directory);
	audit.begin('route-session', { personId: alice, personName: 'Alice' }, item);
	audit.update('route-session', { heartbeat: true, state: 'playing', position: 5 });
	audit.record('login_success', { personId: alice, personName: 'Alice' });
	installAuth(app, { directory, publicDirectory: path.resolve('public'), localPort: local.address().port,
		localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'], audit });
	const base = `http://127.0.0.1:${local.address().port}`;
	const grouped = await (await fetch(base + '/api/activity?group=sessions')).json();
	const plain = await (await fetch(base + '/api/activity')).json();
	const bogus = await (await fetch(base + '/api/activity?group=events')).json();
	assert.equal(grouped.page.total, 2, 'playback and watch_started fold; login passes through');
	assert.equal(grouped.recent.length, 2);
	assert.equal(plain.page.total, 3);
	assert.equal(plain.recent.length, 3);
	assert.equal(bogus.page.total, 3, 'an unknown grouping falls back to the default');
	assert.equal(bogus.recent.length, 3);
});
