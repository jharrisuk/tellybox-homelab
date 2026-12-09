// home-rows-composition — page 0 opens with personal rows plus discovery.
//
// Page 0 carries all six personal rows plus the first two registry rails
// (trending, then newThisWeek); every later page carries six registry rails.
// The excludeIds dedupe, the category-once rule, the 12-item rail cap and an
// honest rowsDone are all preserved.
//
// Run: node --test server/test/home-rows-composition.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	HOME_FIXED_ROWS, HOME_FIXED_ROW_IDS, HOME_ROW_ITEMS,
	homeRegistryRow, homeRowsPagingRequest, buildHomeRowsPage
} from '../home-rows.mjs';

const item = (Id, Type = 'Movie') => ({ Id, Type, Name: 'Title ' + Id });
// Registry order, leading with the strongest discovery rails (trending, new
// this week, UK TV, documentaries), then charts, genres and providers.
const REGISTRY_IDS = ['trending', 'newThisWeek', 'ukTv', 'documentaries', 'netflixTop10', 'ukTvCharts',
	'filmsAction', 'filmsComedy', 'filmsDrama', 'filmsThriller', 'filmsFamily',
	'seriesCrime', 'seriesComedy', 'seriesDrama', 'highRated',
	'providerNetflix', 'providerApple', 'providerDisney', 'providerPrime', 'providerParamount',
	'seriesSciFi', 'filmsRomance', 'filmsHorror', 'filmsAnimation', 'seriesHistory', 'seriesReality'];

function fixtureRows() {
	const rows = [];
	let n = 0;
	for (const def of HOME_FIXED_ROWS) rows.push({ ...def, items: [item('id-' + n++), item('id-' + n++)] });
	for (const id of REGISTRY_IDS) rows.push({ ...homeRegistryRow({ id }), items: [item('id-' + n++), item('id-' + n++)] });
	return rows;
}

test('page 0 carries all six personal rows plus the first two registry rails', () => {
	const page = buildHomeRowsPage({ rows: fixtureRows(), paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.deepEqual(page.page.map(r => r.id), [...HOME_FIXED_ROW_IDS, 'trending', 'newThisWeek']);
	assert.equal(page.rowsDone, false);
	assert.ok(page.rowsCursor, 'a partial page returns a cursor');
});

test('every page-0 rail carries at most 12 items and no duplicate ids', () => {
	const page = buildHomeRowsPage({ rows: fixtureRows(), paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.ok(page.page.every(r => r.items.length <= HOME_ROW_ITEMS));
	const ids = page.page.flatMap(r => r.items.map(i => i.Id));
	assert.equal(new Set(ids).size, ids.length, 'no duplicate card ids within a page');
});

test('page 1 carries six registry rails continuing the order', () => {
	const rows = fixtureRows();
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	const page1 = buildHomeRowsPage({ rows, paging: { ...homeRowsPagingRequest({ rowsPage: 1 }), cursorRaw: page0.rowsCursor } });
	assert.deepEqual(page1.page.map(r => r.id), REGISTRY_IDS.slice(2, 8));
});

test('the union across pages is the fixed rows plus every registry id exactly once', () => {
	const rows = fixtureRows();
	const collected = [];
	let cursor = null, done = false, pages = 0;
	while (!done) {
		const paging = cursor == null ? homeRowsPagingRequest({ rowsPage: pages }) : { ...homeRowsPagingRequest({ rowsPage: pages }), cursorRaw: cursor };
		const result = buildHomeRowsPage({ rows, paging });
		collected.push(...result.page.map(r => r.id));
		done = result.rowsDone;
		cursor = result.rowsCursor;
		pages++;
		assert.ok(pages < 20, 'the feed terminates');
	}
	assert.deepEqual(collected, [...HOME_FIXED_ROW_IDS, ...REGISTRY_IDS]);
	assert.equal(new Set(collected).size, collected.length, 'each id appears exactly once');
});

test('an empty registry rail is skipped without consuming a slot', () => {
	const rows = fixtureRows();
	rows[HOME_FIXED_ROWS.length] = { ...rows[HOME_FIXED_ROWS.length], items: [] }; // trending is empty
	const page = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	// trending is skipped, so newThisWeek and ukTv fill the two page-0 slots.
	assert.deepEqual(page.page.map(r => r.id), [...HOME_FIXED_ROW_IDS, 'newThisWeek', 'ukTv']);
});

test('rowsDone is true and the cursor null after the last rail', () => {
	const rows = fixtureRows();
	let cursor = null, done = false, pages = 0, last = null;
	while (!done) {
		const paging = cursor == null ? homeRowsPagingRequest({ rowsPage: pages }) : { ...homeRowsPagingRequest({ rowsPage: pages }), cursorRaw: cursor };
		last = buildHomeRowsPage({ rows, paging });
		done = last.rowsDone;
		cursor = last.rowsCursor;
		pages++;
	}
	assert.equal(last.rowsDone, true);
	assert.equal(last.rowsCursor, null);
});

test('a legacy request (no paging fields) is unchanged', () => {
	const parsed = homeRowsPagingRequest({ taste: { genres: [], exclude: [] }, favourites: [] });
	assert.equal(parsed.paging, false);
	assert.equal(parsed.rowsPage, 0);
});
