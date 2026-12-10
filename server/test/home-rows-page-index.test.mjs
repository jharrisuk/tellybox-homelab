// home-rows-page-index — a cursor-less `rowsPage` is a deterministic page index.
//
// Page 0 is the first page (all personal rows plus the first two registry
// rails); `rowsPage` alone addresses the N-th page, a cursor still wins when
// both are present, and the resulting cursor carries the full emitted set so a
// mixed rowsPage -> cursor run never repeats or drops a row.
//
// Run: node --test server/test/home-rows-page-index.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	HOME_FIXED_ROWS, HOME_PAGE0_REGISTRY_RAILS, HOME_REGISTRY_RAILS_PER_PAGE,
	homeRegistryRow, homeRowsPagingRequest, buildHomeRowsPage
} from '../home-rows.mjs';

const item = (Id, Type = 'Movie') => ({ Id, Type, Name: 'Title ' + Id });
const REGISTRY_IDS = ['trending', 'newThisWeek', 'netflixTop10',
	'providerNetflix', 'providerDisney', 'providerApple', 'providerPrime', 'providerParamount',
	'ukTv', 'documentaries', 'ukTvCharts',
	'filmsAction', 'filmsComedy', 'filmsDrama', 'filmsThriller', 'filmsFamily',
	'seriesCrime', 'seriesComedy', 'seriesDrama', 'highRated',
	'seriesSciFi', 'filmsRomance', 'filmsHorror', 'filmsAnimation', 'seriesHistory', 'seriesReality'];

function fixtureRows() {
	const rows = [];
	let n = 0;
	for (const def of HOME_FIXED_ROWS) rows.push({ ...def, items: [item('id-' + n++), item('id-' + n++)] });
	for (const id of REGISTRY_IDS) rows.push({ ...homeRegistryRow({ id }), items: [item('id-' + n++), item('id-' + n++)] });
	return rows;
}

test('rowsPage 0 without a cursor is the first page', () => {
	const rows = fixtureRows();
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.deepEqual(page0.page.map(r => r.id), [...HOME_FIXED_ROWS.map(r => r.id), 'trending', 'newThisWeek']);
});

test('rowsPage 1 without a cursor returns the second page, not the first', () => {
	const rows = fixtureRows();
	const page1 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 1 }) });
	assert.deepEqual(page1.page.map(r => r.id), REGISTRY_IDS.slice(2, 8));
});

test('a cursor-less rowsPage N agrees with the cursor walk (determinism)', () => {
	const rows = fixtureRows();
	for (let page = 0; page < 4; page++) {
		const direct = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: page }) });
		let viaCursor = null;
		for (let p = 0; p <= page; p++) {
			const paging = p === 0
				? homeRowsPagingRequest({ rowsPage: 0 })
				: { ...homeRowsPagingRequest({ rowsPage: 0 }), cursorRaw: viaCursor.rowsCursor };
			viaCursor = buildHomeRowsPage({ rows, paging });
		}
		assert.deepEqual(direct.page, viaCursor.page, 'page ' + page + ' is identical via rowsPage and via cursor');
	}
});

test('a cursor wins over rowsPage when both are present', () => {
	const rows = fixtureRows();
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	// rowsPage says 0, but the cursor says "continue after page 0".
	const next = buildHomeRowsPage({ rows, paging: { ...homeRowsPagingRequest({ rowsPage: 0 }), cursorRaw: page0.rowsCursor } });
	assert.deepEqual(next.page.map(r => r.id), REGISTRY_IDS.slice(2, 8));
});

test('a cursor-less page beyond the end is honestly empty and done', () => {
	const rows = fixtureRows();
	const registryPages = Math.ceil((REGISTRY_IDS.length - HOME_PAGE0_REGISTRY_RAILS) / HOME_REGISTRY_RAILS_PER_PAGE); // 4
	const beyond = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: registryPages + 1 }) });
	assert.equal(beyond.rowsDone, true);
	assert.equal(beyond.rowsCursor, null);
	assert.equal(beyond.page.length, 0);
});

test('the cursor returned from a cursor-less page carries the skipped ids too', () => {
	const rows = fixtureRows();
	const page1 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 1 }) });
	// page1's cursor must continue at page 2, never re-emitting page 0 or 1.
	const page2 = buildHomeRowsPage({ rows, paging: { ...homeRowsPagingRequest({ rowsPage: 0 }), cursorRaw: page1.rowsCursor } });
	assert.deepEqual(page2.page.map(r => r.id), REGISTRY_IDS.slice(8, 14));
});

test('an empty personal row is skipped on page 0 without shifting the registry', () => {
	const rows = fixtureRows();
	rows[2] = { ...rows[2], items: [] }; // becauseYouWatched is empty
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.deepEqual(page0.page.map(r => r.id), ['continue', 'newlyAvailable', 'filmsRecent', 'seriesRecent', 'favourites', 'trending', 'newThisWeek']);
	// The registry frontier is unchanged, so page 1 still begins at netflixTop10.
	const page1 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 1 }) });
	assert.deepEqual(page1.page.map(r => r.id), REGISTRY_IDS.slice(2, 8));
});
