// home-rows-personal-filter — the catalogue quality filters are scoped.
//
// `minRating` applies to the Discover registry tail only (never the six fixed
// personal rows); `docLanguage` is documentaries-only (the `documentaries`
// rail, never any other category or personal row). Dedupe (exclude/emitted)
// still applies to every row.
//
// Run: node --test server/test/home-rows-personal-filter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { HOME_FIXED_ROW_IDS, homeRowsPagingRequest, buildHomeRowsPage } from '../home-rows.mjs';

const card = (Id, extra = {}) => ({ Id, Type: 'Movie', Name: 'Title ' + Id, ...extra });

test('minRating filters the registry tail but never the personal rows', () => {
	const rows = [
		{ id: 'continue', title: 'Continue watching', items: [card('a', { rating: 3 })] },
		{ id: 'favourites', title: 'Your favourites', items: [card('b', { rating: 2 })] },
		{ id: 'trending', title: 'Trending this week', items: [card('c', { rating: 3 }), card('d', { rating: 9 })] }
	];
	const page = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0, minRating: 7 }) });
	const byId = Object.fromEntries(page.page.map(r => [r.id, r.items.map(i => i.Id)]));
	assert.deepEqual(byId.continue, ['a'], 'a personal row keeps a below-floor title');
	assert.deepEqual(byId.favourites, ['b'], 'a personal row keeps a below-floor title');
	assert.deepEqual(byId.trending, ['d'], 'a tail row drops the below-floor title');
});

test('docLanguage filters the documentaries row only, never personal or other tail rows', () => {
	const rows = [
		{ id: 'continue', title: 'Continue watching', items: [card('a', { originalLanguage: 'fr' })] },
		{ id: 'trending', title: 'Trending', items: [card('b', { originalLanguage: 'fr' }), card('c', { originalLanguage: 'en' })] },
		{ id: 'documentaries', title: 'Documentaries', items: [card('d', { originalLanguage: 'fr' }), card('e', { originalLanguage: 'en' })] }
	];
	const page = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0, docLanguage: 'en' }) });
	const byId = Object.fromEntries(page.page.map(r => [r.id, r.items.map(i => i.Id)]));
	assert.deepEqual(byId.continue, ['a'], 'a personal row keeps a foreign-language title');
	assert.deepEqual(byId.trending, ['b', 'c'], 'a non-documentary tail row keeps a foreign-language title');
	assert.deepEqual(byId.documentaries, ['e'], 'the documentaries row drops the foreign-language title');
});

test('an empty docLanguage changes nothing', () => {
	const rows = [
		{ id: 'continue', title: 'Continue watching', items: [card('a', { originalLanguage: 'fr' })] },
		{ id: 'documentaries', title: 'Documentaries', items: [card('b', { originalLanguage: 'fr' }), card('c', { originalLanguage: 'en' })] }
	];
	const page = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0, docLanguage: '' }) });
	const byId = Object.fromEntries(page.page.map(r => [r.id, r.items.map(i => i.Id)]));
	assert.deepEqual(byId.documentaries, ['b', 'c'], 'no docLanguage means no documentary language filter');
});

test('personal rows are independent of each other even though the filters are exempt', () => {
	const rows = [
		{ id: 'continue', title: 'Continue watching', items: [card('a', { rating: 3 })] },
		{ id: 'newlyAvailable', title: 'Newly available', items: [card('a')] } // same identity, both honest rows
	];
	const page = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0, minRating: 7 }) });
	const byId = Object.fromEntries(page.page.map(r => [r.id, r.items.map(i => i.Id)]));
	// The client may replace Continue with its own shelf, so a title also held by
	// another personal row must not be stripped from it (both rows are honest).
	assert.deepEqual(byId.continue, ['a'], 'Continue keeps its below-floor title');
	assert.deepEqual(byId.newlyAvailable, ['a'], 'Newly available keeps the same title too');
});

test('every fixed personal row survives the filters untouched', () => {
	for (const id of HOME_FIXED_ROW_IDS) {
		const rows = [{ id, title: id, items: [card('x', { rating: 1, originalLanguage: 'zz' })] }];
		const page = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0, minRating: 9, docLanguage: 'en' }) });
		assert.equal(page.page.length, 1, id + ' is not emptied by the filters');
		assert.equal(page.page[0].items.length, 1, id + ' keeps its card');
	}
});

test('the page-index skip counts a below-floor personal row as non-empty', () => {
	const rows = [
		{ id: 'continue', title: 'Continue watching', items: [card('a', { rating: 2 })] },
		{ id: 'newlyAvailable', title: 'Newly available', items: [card('b', { rating: 2 })] },
		{ id: 'becauseYouWatched', title: 'Because you watched', items: [card('c', { rating: 2 })] },
		{ id: 'filmsRecent', title: 'Recently added films', items: [card('d', { rating: 2 })] },
		{ id: 'trending', title: 'Trending', items: [card('e', { rating: 8 })] }
	];
	// With minRating 7 the four personal rows still count (exempt), so page 0 is
	// those four personal rows plus the trending rail (which passes on its own).
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0, minRating: 7 }) });
	assert.deepEqual(page0.page.map(r => r.id), ['continue', 'newlyAvailable', 'becauseYouWatched', 'filmsRecent', 'trending']);
	const page1 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 1, minRating: 7 }) });
	assert.equal(page1.rowsDone, true, 'the feed ends after the single registry rail');
});
