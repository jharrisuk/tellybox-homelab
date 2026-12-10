// home-rows-cursor — the home cursor frontier is a registry position, never an
// index into the rebuilt row list.
//
// The row list is rebuilt every time the 45s memo expires (or the memo key
// changes), and deadline-truncated rails come and go between builds. A cursor
// that carries an index into rows[] therefore skips or repeats a rail. This
// file pins the fix: the frontier is the next static registry position, so a
// rail that was empty (or missing) on one build is still reached correctly on
// the next.
//
// Run: node --test server/test/home-rows-cursor.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	HOME_FIXED_ROWS, HOME_FIXED_ROW_IDS,
	homeRegistryRow, homeRowsPagingRequest, buildHomeRowsPage
} from '../home-rows.mjs';

const item = (Id, Type = 'Movie', extra = {}) => ({ Id, Type, Name: 'Title ' + Id, ...extra });

const REGISTRY_IDS = ['trending', 'newThisWeek', 'netflixTop10',
	'providerNetflix', 'providerDisney', 'providerApple', 'providerPrime', 'providerParamount',
	'ukTv', 'documentaries', 'ukTvCharts',
	'filmsAction', 'filmsComedy', 'filmsDrama', 'filmsThriller', 'filmsFamily',
	'seriesCrime', 'seriesComedy', 'seriesDrama', 'highRated',
	'seriesSciFi', 'filmsRomance', 'filmsHorror', 'filmsAnimation', 'seriesHistory', 'seriesReality'];

// A production-shaped build: every registry rail is tagged with its static
// `registryIndex`, and `omit`/`empty` let a test simulate a deadline-truncated
// rail that is absent (or empty) on one build and present on the next.
function buildRows({ omit = [], empty = [] }) {
	const rows = [];
	let n = 0;
	for (const def of HOME_FIXED_ROWS) rows.push({ ...def, items: [item('id-' + n++), item('id-' + n++)] });
	REGISTRY_IDS.forEach((id, index) => {
		if (omit.includes(id)) return;
		rows.push({ ...homeRegistryRow({ id }), registryIndex: index, items: empty.includes(id) ? [] : [item('id-' + n++), item('id-' + n++)] });
	});
	return rows;
}

test('page 0 carries the six personal rows plus the first two registry rails', () => {
	const rows = buildRows({});
	const page0 = buildHomeRowsPage({ rows, registryLength: REGISTRY_IDS.length, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.deepEqual(page0.page.map(r => r.id), [...HOME_FIXED_ROW_IDS, 'trending', 'newThisWeek']);
});

test('a rail missing on page 0 and present on page 1 is still reached (memo expiry)', () => {
	const registryLength = REGISTRY_IDS.length;
	// Build #1 (page 0): netflixTop10 is truncated, so it is absent from the row list.
	const page0 = buildHomeRowsPage({ rows: buildRows({ omit: ['netflixTop10'] }), registryLength, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.deepEqual(page0.page.map(r => r.id), [...HOME_FIXED_ROW_IDS, 'trending', 'newThisWeek']);
	assert.ok(page0.rowsCursor, 'page 0 returns a cursor');

	// Build #2 (page 1, after the memo expired): netflixTop10 is back. The cursor must
	// resume at registry position 2 (netflixTop10), never skip it.
	const page1 = buildHomeRowsPage({ rows: buildRows({}), registryLength, paging: { ...homeRowsPagingRequest({ rowsPage: 1 }), cursorRaw: page0.rowsCursor } });
	assert.deepEqual(page1.page.map(r => r.id), REGISTRY_IDS.slice(2, 8), 'page 1 continues at netflixTop10 with no skipped category');
});

test('a rail empty on page 0 and present on page 1 is still reached', () => {
	const registryLength = REGISTRY_IDS.length;
	const page0 = buildHomeRowsPage({ rows: buildRows({ empty: ['netflixTop10'] }), registryLength, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.deepEqual(page0.page.map(r => r.id), [...HOME_FIXED_ROW_IDS, 'trending', 'newThisWeek']);
	const page1 = buildHomeRowsPage({ rows: buildRows({}), registryLength, paging: { ...homeRowsPagingRequest({ rowsPage: 1 }), cursorRaw: page0.rowsCursor } });
	assert.deepEqual(page1.page.map(r => r.id), REGISTRY_IDS.slice(2, 8));
});

test('a rail present on page 0 and missing on page 1 skips only that rail', () => {
	const registryLength = REGISTRY_IDS.length;
	const page0 = buildHomeRowsPage({ rows: buildRows({}), registryLength, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	// Rebuild for page 1 omits providerNetflix (position 3): the six page-1 slots
	// are filled by the next present rails in registry order, with no repeat and
	// no extra skip beyond the genuinely-missing providerNetflix rail.
	const page1 = buildHomeRowsPage({ rows: buildRows({ omit: ['providerNetflix'] }), registryLength, paging: { ...homeRowsPagingRequest({ rowsPage: 1 }), cursorRaw: page0.rowsCursor } });
	assert.deepEqual(page1.page.map(r => r.id), REGISTRY_IDS.slice(2, 9).filter(id => id !== 'providerNetflix'));
});

test('a full walk with a drifting truncation never repeats a category and terminates', () => {
	const registryLength = REGISTRY_IDS.length;
	// Each page is served from a fresh build whose truncation point drifts, as
	// the deadline race does in production. A rail that is genuinely truncated
	// when its position is reached is skipped (never revisited), but the walk
	// never repeats a category and always terminates.
	const seen = [];
	let cursor = null, done = false, pages = 0;
	while (!done && pages < 100) {
		const omit = pages % 3 === 1 ? ['netflixTop10'] : pages % 3 === 2 ? ['documentaries'] : [];
		const rows = buildRows({ omit });
		const paging = cursor == null ? homeRowsPagingRequest({ rowsPage: pages }) : { ...homeRowsPagingRequest({ rowsPage: pages }), cursorRaw: cursor };
		const result = buildHomeRowsPage({ rows, registryLength, paging });
		for (const row of result.page) seen.push(row.id);
		done = result.rowsDone;
		cursor = result.rowsCursor;
		pages++;
	}
	assert.equal(done, true, 'the walk terminates');
	assert.ok(pages < 100, 'the walk terminates in a bounded number of pages');
	assert.equal(new Set(seen).size, seen.length, 'no category id is ever repeated');
});
