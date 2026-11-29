import test from 'node:test';
import assert from 'node:assert/strict';
import { createHomeContinue, CONTINUE_MAX_AGE_DAYS } from '../home-continue.mjs';

// Owner rule: the production route opts into a 30-day age cutoff. These tests
// pin the default, the cutoff boundary behaviour, the unknown-timestamp escape
// hatch, the recency order and the one-card-per-series winner.
const DAY = 86400000;
const NOW = 1_800_000_000_000;

const guid = value => value.toString(16).padStart(32, '0');
const show = (id, name) => ({
	Id: id, Name: name, Type: 'Series', Source: 'local', Genres: ['Drama'], Artwork: '/art/' + id
});
const episode = (id, showId, name, season, number) => ({
	Id: id, Name: name, Type: 'Episode', MediaType: 'Video', Source: 'local', SeriesId: showId,
	SeriesName: 'Fixture Show', ParentIndexNumber: season, IndexNumber: number,
	RunTimeTicks: 2400e7, Genres: ['Drama'], Artwork: '/art/' + id
});
const progress = (itemId, showId, position, updated) => ({
	itemId, seriesId: showId, position, duration: 2400, updated, completed: false, state: 'playing'
});
const lookupOf = groups => async ids => ids.flatMap(id => groups[id] || []);
const helper = (lookup, options = {}) => createHomeContinue({ lookup, now: () => NOW, ...options });
const request = (items, history) => ({ items, history, deadline: NOW + 2000 });

test('the owner default is 30 days and the helper default stays disabled for direct callers', async () => {
	assert.equal(CONTINUE_MAX_AGE_DAYS, 30);
	const showId = guid(0xa01), epId = guid(0xa0101);
	const items = [show(showId, 'Old Show')];
	const history = [progress(epId, showId, 300, NOW - 40 * DAY)];
	const lookup = lookupOf({ [showId]: [episode(epId, showId, 'Stale', 1, 1)] });

	const disabled = await helper(lookup)(request(items, history));
	assert.deepEqual(disabled.episodes.map(item => item.Id), [epId],
		'a direct caller that does not opt in keeps the old behaviour');

	const enabled = await helper(lookup, { maxAgeDays: 30 })(request(items, history));
	assert.deepEqual(enabled.episodes, [], 'the production 30-day rule drops a 40-day-old episode');
});

test('a 10-day-old episode and a zero-timestamp episode stay; a 40-day-old one drops', async () => {
	const oldShow = guid(0xb01), oldEp = guid(0xb0101);
	const freshShow = guid(0xb02), freshEp = guid(0xb0201);
	const unknownShow = guid(0xb03), unknownEp = guid(0xb0301);
	const items = [show(oldShow, 'Old'), show(freshShow, 'Fresh'), show(unknownShow, 'Unknown')];
	const history = [
		progress(oldEp, oldShow, 300, NOW - 40 * DAY),
		progress(freshEp, freshShow, 300, NOW - 10 * DAY),
		// No usable event time: cannot be proven stale, so it is kept.
		progress(unknownEp, unknownShow, 300, 0)
	];
	const lookup = lookupOf({
		[oldShow]: [episode(oldEp, oldShow, 'Old', 1, 1)],
		[freshShow]: [episode(freshEp, freshShow, 'Fresh', 1, 1)],
		[unknownShow]: [episode(unknownEp, unknownShow, 'Unknown', 1, 1)]
	});

	const result = await helper(lookup, { maxAgeDays: 30 })(request(items, history));
	assert.deepEqual(result.episodes.map(item => item.Id), [freshEp, unknownEp]);
	assert.equal(result.availability.status, 'complete');
	assert.equal(result.availability.resolved, 2);
});

test('newest activity stays first after the age filter', async () => {
	const newestShow = guid(0xc01), newestEp = guid(0xc0101);
	const middleShow = guid(0xc02), middleEp = guid(0xc0201);
	const olderShow = guid(0xc03), olderEp = guid(0xc0301);
	const items = [show(newestShow, 'Newest'), show(middleShow, 'Middle'), show(olderShow, 'Older')];
	const history = [
		progress(olderEp, olderShow, 200, NOW - 20 * DAY),
		progress(newestEp, newestShow, 100, NOW - 1 * DAY),
		progress(middleEp, middleShow, 400, NOW - 5 * DAY)
	];
	const lookup = lookupOf({
		[newestShow]: [episode(newestEp, newestShow, 'Newest', 1, 1)],
		[middleShow]: [episode(middleEp, middleShow, 'Middle', 1, 1)],
		[olderShow]: [episode(olderEp, olderShow, 'Older', 1, 1)]
	});

	const result = await helper(lookup, { maxAgeDays: 30 })(request(items, history));
	assert.deepEqual(result.episodes.map(item => item.Id), [newestEp, middleEp, olderEp],
		'_continueUpdated descending survives the filter');
	assert.deepEqual(result.episodes.map(item => item._resume), [100, 400, 200],
		'position only breaks a timestamp tie, never the recency order');
});

test('the series dedupe still picks the newest episode inside the window', async () => {
	const showId = guid(0xd01), staleEp = guid(0xd0101), freshEp = guid(0xd0102);
	const items = [show(showId, 'One Card')];
	const history = [
		progress(staleEp, showId, 600, NOW - 40 * DAY),
		progress(freshEp, showId, 200, NOW - 2 * DAY)
	];
	const lookup = lookupOf({
		[showId]: [episode(staleEp, showId, 'Stale', 1, 1), episode(freshEp, showId, 'Fresh', 1, 2)]
	});

	const result = await helper(lookup, { maxAgeDays: 30 })(request(items, history));
	assert.equal(result.episodes.length, 1, 'one card per series');
	assert.equal(result.episodes[0].Id, freshEp, 'the newest episode represents the series');
	assert.equal(result.episodes[0].IndexNumber, 2);
	assert.equal(result.episodes[0]._resume, 200, 'the newest episode keeps its own exact position');
});
