import test from 'node:test';
import assert from 'node:assert/strict';
import {
	partitionComingSoon,
	sportComingUp,
	comingSoonResponse,
	SPORT_COMING_UP_MAX,
	SPORT_COMING_UP_HOURS,
	SPORT_LIVE_GRACE_MS
} from '../coming-soon.mjs';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();

function movie(id, { released, library, offsetDays }) {
	return {
		type: 'movie', id, title: 'Film ' + id,
		date: iso(NOW + offsetDays * 86400000),
		dateLabel: released ? 'Released' : 'Digital release', released, ratings: [],
		...(library ? { library } : {})
	};
}
function series(id, { released, library, offsetDays }) {
	return {
		type: 'tv', id, title: 'Show ' + id,
		date: iso(NOW + offsetDays * 86400000),
		dateLabel: released ? 'Aired' : 'Next episode airs', released, ratings: [],
		...(library ? { library } : {})
	};
}
function fixture(title, offsetMs) {
	return { type: 'sport', id: 'sport-' + title, title, date: iso(NOW + offsetMs), competition: 'League', channels: [] };
}

// --- legacy shape -------------------------------------------------------
test('the legacy keys stay byte-compatible in the reshaped response', () => {
	const upcoming = {
		tv: [series(1, { released: false, offsetDays: 2 })],
		movies: [movie(2, { released: true, library: { id: 'jf-1', type: 'movie' }, offsetDays: -1 })],
		unavailable: [],
		checkedAt: '2026-12-08T12:00:00.000Z'
	};
	const sport = [fixture('Arsenal v Spurs', 3600000), fixture('Celtic v Rangers', 7200000)];
	const response = comingSoonResponse(upcoming, { sport, sportUnavailable: false, sportDisabled: false, now: NOW });

	// The exact objects the web/phone read are unchanged.
	assert.deepEqual(response.movies, upcoming.movies);
	assert.deepEqual(response.tv, upcoming.tv);
	assert.deepEqual(response.sport, sport);
	assert.equal(response.unavailable, upcoming.unavailable);
	assert.equal(response.checkedAt, upcoming.checkedAt);
	// The new keys are present and derived from the same data.
	assert.ok(Array.isArray(response.newlyAvailable));
	assert.ok(Array.isArray(response.thisWeek));
	assert.ok(Array.isArray(response.later));
	assert.deepEqual(response.sportComingUp, sportComingUp(sport, NOW));
});

test('disabled/unavailable sport still leaves the legacy sport array empty and flagged', () => {
	const upcoming = { tv: [], movies: [], unavailable: [] };
	const disabled = comingSoonResponse(upcoming, { sport: [], sportDisabled: true, now: NOW });
	assert.deepEqual(disabled.sport, []);
	assert.equal(disabled.sportDisabled, true);
	assert.equal(disabled.sportUnavailable, undefined);
	const unavailable = comingSoonResponse(upcoming, { sport: [], sportUnavailable: true, now: NOW });
	assert.equal(unavailable.sportUnavailable, true);
	assert.equal(unavailable.sportDisabled, undefined);
});

// --- partition ----------------------------------------------------------
test('the partitions are disjoint and exhaustive over the same data', () => {
	const tv = [
		series(10, { released: true, library: { id: 's10', type: 'series' }, offsetDays: -3 }),   // newlyAvailable
		series(11, { released: true, offsetDays: -1 }),                                             // later
		series(12, { released: false, offsetDays: 3, library: { id: 's12', type: 'series' } }),     // thisWeek (own but future)
		series(13, { released: false, offsetDays: 5 })                                               // thisWeek
	];
	const movies = [
		movie(20, { released: true, library: { id: 'm20', type: 'movie' }, offsetDays: -2 }),      // newlyAvailable
		movie(21, { released: false, offsetDays: 1 }),                                               // thisWeek
		movie(22, { released: true, offsetDays: -4 })                                                // later
	];
	const { newlyAvailable, thisWeek, later } = partitionComingSoon({ tv, movies });

	const buckets = [...newlyAvailable, ...thisWeek, ...later];
	const titles = buckets.map(item => item.title);
	const sourceTitles = [...tv, ...movies].map(item => item.title);
	assert.equal(buckets.length, sourceTitles.length, 'nothing dropped');
	assert.equal(new Set(titles).size, titles.length, 'no duplicate title across buckets');
	assert.deepEqual([...new Set(titles)].sort(), [...new Set(sourceTitles)].sort(), 'exhaustive: every title in exactly one bucket');
});

test('newlyAvailable only holds items that are released and playable now', () => {
	const items = {
		tv: [
			series(1, { released: true, library: { id: 'a', type: 'series' }, offsetDays: -2 }),
			series(2, { released: true, offsetDays: -1 }),                       // released, not playable
			series(3, { released: false, library: { id: 'c', type: 'series' }, offsetDays: 1 }) // playable but future
		],
		movies: [
			movie(4, { released: true, library: { id: 'd', type: 'movie' }, offsetDays: -3 }),
			movie(5, { released: false, offsetDays: 2 })
		]
	};
	const { newlyAvailable } = partitionComingSoon(items);
	assert.deepEqual(newlyAvailable.map(i => i.title).sort(), ['Film 4', 'Show 1']);
	for (const item of newlyAvailable) {
		assert.equal(item.released, true, 'every newlyAvailable item is released');
		assert.ok(item.library && typeof item.library === 'object', 'every newlyAvailable item is playable (has a library link)');
	}
});

test('released-but-unplayable items land in later, never newlyAvailable', () => {
	const { newlyAvailable, later } = partitionComingSoon({
		movies: [movie(1, { released: true, offsetDays: -1 }), movie(2, { released: true, library: { id: 'x', type: 'movie' }, offsetDays: -2 })]
	});
	assert.deepEqual(newlyAvailable.map(i => i.title), ['Film 2']);
	assert.deepEqual(later.map(i => i.title), ['Film 1']);
});

// --- sport --------------------------------------------------------------
test('sportComingUp caps at 12 and bounds to 48h, keeping kick-off order', () => {
	const fixtures = Array.from({ length: 20 }, (_, i) => fixture('f' + i, i * 3600000));
	const out = sportComingUp(fixtures, NOW);
	assert.equal(out.length, SPORT_COMING_UP_MAX);
	for (const item of out) {
		const t = Date.parse(item.date);
		assert.ok(t >= NOW - SPORT_LIVE_GRACE_MS, 'not older than the grace');
		assert.ok(t <= NOW + SPORT_COMING_UP_HOURS * 3600000, 'not beyond 48h');
	}
	const times = out.map(item => Date.parse(item.date));
	assert.deepEqual(times, [...times].sort((a, b) => a - b), 'soonest first');
});

test('a fixture inside the live grace stays, one outside is dropped', () => {
	const insideGrace = fixture('just kicked off', -30 * 60 * 1000);
	const outsideGrace = fixture('kicked off an hour ago', -61 * 60 * 1000);
	const beyondWindow = fixture('in three days', 49 * 3600000);
	const inWindow = fixture('tomorrow', 3600000);
	const out = sportComingUp([outsideGrace, insideGrace, beyondWindow, inWindow], NOW);
	const titles = out.map(item => item.title);
	assert.ok(titles.includes('just kicked off'));
	assert.ok(titles.includes('tomorrow'));
	assert.ok(!titles.includes('kicked off an hour ago'));
	assert.ok(!titles.includes('in three days'));
});

test('the cap counts after the window/grace filter, never counting dropped fixtures', () => {
	const inWindow = Array.from({ length: 15 }, (_, i) => fixture('in' + i, i * 3600000));
	const stale = Array.from({ length: 5 }, (_, i) => fixture('stale' + i, -(2 + i) * 3600000));
	const out = sportComingUp([...stale, ...inWindow], NOW);
	assert.equal(out.length, SPORT_COMING_UP_MAX);
	for (const item of out) {
		assert.ok(Date.parse(item.date) >= NOW - SPORT_LIVE_GRACE_MS, 'the capped list only holds in-window fixtures');
	}
});
