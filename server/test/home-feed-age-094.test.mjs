import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHomeFeed } from '../home-feed.mjs';

// Owner rule: the production route opts buildHomeFeed into the same 30-day
// Continue age cutoff as home-continue.mjs, so films no longer linger for ever.
// The option itself defaults to 0 (disabled) for direct callers.
const DAY = 86400000;
const NOW = 1_800_000_000_000;

const film = (id, name, tmdb) => ({
	Id: id, Name: name, Type: 'Movie', Source: 'local', Genres: ['Drama'],
	Artwork: '/art/' + id, ProviderIds: { Tmdb: String(tmdb) }
});
const watched = (id, updated) => ({
	itemId: id, seriesId: null, position: 600, duration: 7200, completed: false, updated
});
const continueIds = feed => feed.rows.find(row => row.id === 'continue').items.map(item => item.Id);

test('the production 30-day rule drops a 40-day-old film and keeps a 10-day-old one', () => {
	const items = [film('old-film', 'Old Film', 901), film('fresh-film', 'Fresh Film', 902), film('zero-film', 'Zero Film', 903)];
	const history = [watched('old-film', NOW - 40 * DAY), watched('fresh-film', NOW - 10 * DAY), watched('zero-film', 0)];
	const progress = { 'old-film': 600, 'fresh-film': 600, 'zero-film': 600 };

	const feed = buildHomeFeed({ items, history, progress, continueMaxAgeDays: 30, now: NOW });
	assert.deepEqual(continueIds(feed), ['fresh-film', 'zero-film'],
		'a 40-day-old film is gone, the 10-day-old one stays');
});

test('a zero-timestamp film stays because staleness cannot be proven', () => {
	const items = [film('unknown-film', 'Unknown Film', 911)];
	const feed = buildHomeFeed({
		items, history: [watched('unknown-film', 0)], progress: { 'unknown-film': 600 },
		continueMaxAgeDays: 30, now: NOW
	});
	assert.deepEqual(continueIds(feed), ['unknown-film']);
});

test('newest activity stays first after the film age filter', () => {
	const items = [film('older-film', 'Older Film', 921), film('newest-film', 'Newest Film', 922), film('middle-film', 'Middle Film', 923)];
	const history = [watched('older-film', NOW - 20 * DAY), watched('newest-film', NOW - 1 * DAY), watched('middle-film', NOW - 5 * DAY)];
	const progress = { 'older-film': 300, 'newest-film': 900, 'middle-film': 600 };

	const feed = buildHomeFeed({ items, history, progress, continueMaxAgeDays: 30, now: NOW });
	assert.deepEqual(continueIds(feed), ['newest-film', 'middle-film', 'older-film'],
		'_updated descending survives the film filter');
	assert.deepEqual(feed.rows.find(row => row.id === 'continue').items.map(item => item._resume), [900, 600, 300],
		'position only breaks a timestamp tie, never the recency order');
});

test('direct buildHomeFeed callers keep the old behaviour without the option', () => {
	const items = [film('old-film', 'Old Film', 931), film('fresh-film', 'Fresh Film', 932)];
	const history = [watched('old-film', NOW - 40 * DAY), watched('fresh-film', NOW - 10 * DAY)];
	const progress = { 'old-film': 600, 'fresh-film': 600 };

	const legacy = buildHomeFeed({ items, history, progress, now: NOW });
	assert.deepEqual(continueIds(legacy), ['fresh-film', 'old-film'],
		'no option means no age cutoff, exactly as before');

	const disabled = buildHomeFeed({ items, history, progress, continueMaxAgeDays: 0, now: NOW });
	assert.deepEqual(continueIds(disabled), ['fresh-film', 'old-film'], '0 explicitly disables the rule');
});
