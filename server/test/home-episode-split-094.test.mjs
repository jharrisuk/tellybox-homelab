/* Release 094: Home separates "Next up" from "New episodes".
 *
 * The liked-series release lookup returns every episode of the viewer's shows,
 * so the client decides what each show means: an engaged show resumes or moves
 * to its first unwatched episode, while a show with no progress is only "new"
 * for 30 days. These checks run the real helpers out of public/app.js in a
 * small sandbox with fake history and favourites.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const appJs = readFileSync(fileURLToPath(new URL('../public/app.js', import.meta.url)), 'utf8');

function section(startMarker, endMarker) {
	const start = appJs.indexOf(startMarker);
	assert.notEqual(start, -1, 'missing marker: ' + startMarker);
	const end = appJs.indexOf(endMarker, start);
	assert.notEqual(end, -1, 'missing end marker: ' + endMarker);
	return appJs.slice(start, end);
}

const helpers = [
	section('function episodeAliasIds(episode) {', 'function episodeRuntimeSeconds(episode) {'),
	section('function episodeRuntimeSeconds(episode) {', 'function historyPosition(history, episode) {'),
	section('function historyPosition(history, episode) {', 'function historyWatched(history, episode) {'),
	section('function historyWatched(history, episode) {', 'function episodeAvailableNow(episode, now) {'),
	section('function episodeAvailableNow(episode, now) {', '// Canonical show identity'),
	section('function seriesCanonicalIndex(episodes, extraIds) {', 'function firstEpisodeAfter(show, season, number, history) {'),
	section('function firstEpisodeAfter(show, season, number, history) {', 'function firstRegularEpisode(show, history) {'),
	section('function firstRegularEpisode(show, history) {', '// The liked-series release lookup'),
	section('function homeEpisodeRowsData(now = Date.now()) {', '// Kept as the feed\'s single entry point'),
].join('\n');

function episodeSandbox({ liked = [], items = [], continueItems = [] } = {}) {
	const likedSet = new Set(liked);
	const likedKey = [...likedSet].sort().join('|');
	const likedEpisodesState = { loaded: true, key: likedKey, items };
	const homeFeedState = { data: { rows: continueItems.length ? [{ id: 'continue', items: continueItems }] : [] } };
	const factory = new Function(
		'likedSeriesIds', 'likedEpisodesState', 'likedSeriesKey', 'localEpisodeHistory',
		'readFavourites', 'homeFeedState',
		helpers + '\nreturn { homeEpisodeRowsData };'
	);
	return factory(
		() => likedSet,
		likedEpisodesState,
		value => [...value].sort().join('|'),
		() => ({ watched: new Set(), positions: new Map() }),
		() => ({}),
		homeFeedState
	);
}

const id = letter => letter.repeat(32);
const NOW = Date.parse('2026-11-29T12:00:00Z');
const day = 24 * 60 * 60 * 1000;

function episode(series, season, number, date, extra = {}) {
	return {
		Id: `${series[0]}-${season}-${number}`,
		Type: 'Episode',
		Name: `Show ${series[0].toUpperCase()} S${season}E${number}`,
		SeriesId: series,
		SeriesName: `Show ${series[0].toUpperCase()}`,
		ParentIndexNumber: season,
		IndexNumber: number,
		PremiereDate: date,
		RunTimeTicks: 3000e7,
		...extra,
	};
}

const watched = { UserData: { Played: true } };
const inProgress = seconds => ({ UserData: { PlaybackPositionTicks: seconds * 1e7 } });

test('engaged shows become Next up, recent untouched shows stay New episodes', () => {
	const resumeShow = id('a');
	const afterProgressShow = id('b');
	const freshShow = id('c');
	const oldShow = id('d');
	const continueShow = id('e');
	const items = [
		episode(resumeShow, 1, 1, '2026-01-01', watched),
		episode(resumeShow, 1, 2, '2026-01-02', inProgress(600)),
		episode(afterProgressShow, 1, 1, '2026-01-03', watched),
		episode(afterProgressShow, 1, 2, '2026-01-04'),
		episode(freshShow, 1, 1, '2026-11-20'),
		episode(freshShow, 1, 2, '2026-11-21'),
		episode(oldShow, 1, 1, '2026-09-01'),
		episode(continueShow, 1, 1, '2026-11-25'),
	];
	const continueItem = items.find(item => item.SeriesId === continueShow);
	const sandbox = episodeSandbox({
		liked: [resumeShow, afterProgressShow, freshShow, oldShow, continueShow],
		items,
		continueItems: [continueItem],
	});
	const rows = sandbox.homeEpisodeRowsData(NOW);

	assert.deepEqual(rows.map(row => row.id), ['next-up', 'new-episodes']);
	const [nextUp, newEpisodes] = rows;
	assert.equal(nextUp.title, 'Next up');
	assert.equal(nextUp.note, 'Where you left off in your shows');
	assert.equal(newEpisodes.title, 'New episodes of your shows');
	assert.equal(newEpisodes.note, 'Fresh episodes from the shows you like');

	assert.deepEqual(nextUp.items.map(item => item.Id), ['b-1-2', 'a-1-2'],
		'resume and first-after-progress picks, newest premiere first');
	assert.deepEqual(newEpisodes.items.map(item => item.Id), ['c-1-1'],
		'only the recent first episode of a show with no progress');

	const all = [...nextUp.items, ...newEpisodes.items];
	assert.equal(new Set(all.map(item => item.SeriesId)).size, all.length, 'one card per canonical series');
	assert.equal(newEpisodes.items.some(item => item.SeriesId === continueShow), false, 'Continue wins');
	assert.equal(nextUp.items.some(item => item.SeriesId === freshShow), false, 'a show is never in both rails');
	assert.equal(all.some(item => item.SeriesId === oldShow), false, 'an older untouched show is not news');
});

test('the New episodes window is inclusive at 30 days and excludes older picks', () => {
	const insideShow = id('f');
	const boundaryShow = id('g');
	const outsideShow = id('h');
	const items = [
		episode(insideShow, 1, 1, new Date(NOW - 29 * day).toISOString()),
		episode(boundaryShow, 1, 1, new Date(NOW - 30 * day).toISOString()),
		episode(outsideShow, 1, 1, new Date(NOW - 30 * day - 1000).toISOString()),
	];
	const sandbox = episodeSandbox({ liked: [insideShow, boundaryShow, outsideShow], items });
	const rows = sandbox.homeEpisodeRowsData(NOW);
	assert.deepEqual(rows.map(row => row.id), ['new-episodes']);
	assert.deepEqual(rows[0].items.map(item => item.Id), ['f-1-1', 'g-1-1']);
	assert.equal(rows[0].items.some(item => item.Id === 'h-1-1'), false, '31 days old is not new');
});

test('a show whose next episode is already in Continue is omitted from both derived rails', () => {
	const show = id('i');
	const items = [
		episode(show, 1, 1, '2026-11-20', watched),
		episode(show, 1, 2, '2026-11-27'),
	];
	const sandbox = episodeSandbox({
		liked: [show],
		items,
		continueItems: [items[1]],
	});
	assert.deepEqual(sandbox.homeEpisodeRowsData(NOW), [], 'Continue is the only place for this show');
});

test('provider filenames do not repeat the episode number in the card meta line', () => {
	const helper = section('function episodeNameLooksLikeProviderFile(name, episode) {', 'function homeEpisodeTile(episode) {');
	const looksLikeFile = new Function(helper + '\nreturn episodeNameLooksLikeProviderFile;')();
	const item = episode(id('j'), 1, 2, '2026-11-20');
	assert.equal(looksLikeFile('Show.Name.S01E02.1080p.WEB-DL', item), true, 'own SxxEyy token');
	assert.equal(looksLikeFile('Show - S01E02 - The Title', item), true, 'own SxxEyy token in a provider title');
	assert.equal(looksLikeFile('Show.Name.Episode.Title', item), true, 'three dot-separated tokens');
	assert.equal(looksLikeFile('The Title', item), false);
	assert.equal(looksLikeFile('Mr. Robot', item), false, 'two dot-separated tokens are a name');
	assert.equal(looksLikeFile('Show.S02E01', item), false, 'another episode token alone is not this filename');
	assert.equal(looksLikeFile('', item), false);

	const tile = section('function homeEpisodeTile(episode) {', '// Order, dedupe and sanity-check');
	assert.match(tile, /episodeNameLooksLikeProviderFile\(episode\.Name, episode\)/);
	assert.match(tile, /const number = \[Number\.isInteger\(episode\.ParentIndexNumber\)/, 'the S/E line is still shown');
});

test('Home orders Next up before New episodes and routes both through the episode tile', () => {
	const orderSource = section('const homeRowOrder = ', 'const homeRowAllowed = ');
	const order = new Function(orderSource + '\nreturn homeRowOrder;')();
	assert.deepEqual(order, { 'continue': 0, 'next-up': 1, 'new-episodes': 2, 'for-you': 3, 'new': 4 });
	const allowed = new Function('homeRowOrder', 'return new Set(Object.keys(homeRowOrder));')(order);
	assert.ok(allowed.has('next-up'), 'signatures and artwork rehydration see the new rail');

	const rowSection = section('function homeRowSection(row) {', 'function renderHomeFeed() {');
	assert.match(rowSection, /row\.id === 'next-up' \|\| row\.id === 'new-episodes' \? homeEpisodeTile\(item\)/);
});
