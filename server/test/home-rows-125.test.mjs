// home-rows-125 — server S1/S7: the paginated home rows feed contract.
// Every test is pure: it exercises home-rows.mjs with synthetic rows and never
// touches the network, the catalogue or a running server.
//
// Run: node --test server/test/home-rows-125.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	HOME_ROW_ITEMS, EXCLUDE_IDS_CAP, HOME_PAGE0_REGISTRY_RAILS,
	HOME_FIXED_ROWS, HOME_FIXED_ROW_IDS,
	quantizeMinRating, normalizeDocLanguage, normalizeExcludeIds,
	homeRowsPagingRequest, homeRowsMemoKeySegments, homeRowsItemKey,
	itemDedupeKeys, isExcluded, homeCardView, normalizeItemRating, filterRowItems, homeRegistryRow,
	encodeRowsCursor, decodeRowsCursor, buildHomeRowsPage, recordingsCountResult
} from '../home-rows.mjs';

// --- fixtures -----------------------------------------------------------
const item = (Id, Type = 'Movie', extra = {}) => ({ Id, Type, Name: 'Title ' + Id, ...extra });

// The Discover rails registry (stream C). The home tail is one rail per id,
// leading with the personal rails (trending, new this week), then the UK Top 10
// and the five streaming rails, then UK TV, documentaries, charts and genres.
const REGISTRY_IDS = ['trending', 'newThisWeek', 'netflixTop10',
	'providerNetflix', 'providerDisney', 'providerApple', 'providerPrime', 'providerParamount',
	'ukTv', 'documentaries', 'ukTvCharts',
	'filmsAction', 'filmsComedy', 'filmsDrama', 'filmsThriller', 'filmsFamily',
	'seriesCrime', 'seriesComedy', 'seriesDrama', 'highRated',
	'seriesSciFi', 'filmsRomance', 'filmsHorror', 'filmsAnimation', 'seriesHistory', 'seriesReality'];

// A realistic ordered row list: the 6 fixed personal rows plus one rail per
// registry id (as server.mjs assembles it), each with a few distinct cards.
function fixtureRows() {
	const rows = [];
	let n = 0;
	for (const def of HOME_FIXED_ROWS) {
		rows.push({ ...def, items: [item('id-' + n++), item('id-' + n++), item('id-' + n++)] });
	}
	for (const id of REGISTRY_IDS) {
		rows.push({ ...homeRegistryRow({ id }), items: [item('id-' + n++), item('id-' + n++)] });
	}
	return rows;
}
const TOTAL_FIXTURE_ROWS = HOME_FIXED_ROWS.length + REGISTRY_IDS.length;

// --- fixed row registry -------------------------------------------------
test('the fixed row list carries only the six personal rows', () => {
	assert.deepEqual(HOME_FIXED_ROW_IDS, ['continue', 'newlyAvailable', 'becauseYouWatched', 'filmsRecent', 'seriesRecent', 'favourites']);
});

test('the sourceless rows are gone from the fixed list', () => {
	assert.ok(!HOME_FIXED_ROW_IDS.includes('newEpisodes'), 'newEpisodes has no server source and is absent');
	assert.ok(!HOME_FIXED_ROW_IDS.includes('goodNight'), 'goodNight has no server source and is absent');
	// The registry-owned rails must not be hand-listed as fixed rows either.
	for (const id of ['trending', 'ukTv', 'documentaries']) {
		assert.ok(!HOME_FIXED_ROW_IDS.includes(id), `${id} comes from the registry tail, not the fixed list`);
	}
});

test('no row id appears twice: fixed rows never overlap the registry tail', () => {
	const combined = [...HOME_FIXED_ROW_IDS, ...REGISTRY_IDS];
	assert.equal(new Set(combined).size, combined.length, 'fixed + registry ids are unique');
	assert.ok(HOME_FIXED_ROW_IDS.every(id => !REGISTRY_IDS.includes(id)), 'no fixed id is also a registry id');
});

// --- tail built from the registry --------------------------------------
test('homeRegistryRow maps a registry entry to a row with seeAll = id', () => {
	assert.deepEqual(homeRegistryRow({ id: 'ukTv', title: 'UK TV', subLabel: 'British series · no news' }),
		{ id: 'ukTv', title: 'UK TV', subLabel: 'British series · no news', seeAll: 'ukTv' });
	assert.deepEqual(homeRegistryRow({ id: 'filmsAction' }), { id: 'filmsAction', title: 'filmsAction', seeAll: 'filmsAction' });
	assert.equal(homeRegistryRow({ id: '' }), null);
	assert.equal(homeRegistryRow(null), null);
});

test('a paged run over fixed + registry tail walks the registry order after the fixed rows', () => {
	const rows = fixtureRows();
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	// Page 0: all six personal rows plus the first two registry rails.
	assert.deepEqual(page0.page.map(r => r.id), [...HOME_FIXED_ROW_IDS, 'trending', 'newThisWeek']);
	const paging1 = { ...homeRowsPagingRequest({ rowsPage: 1 }), cursorRaw: page0.rowsCursor };
	const page1 = buildHomeRowsPage({ rows, paging: paging1 });
	assert.deepEqual(page1.page.map(r => r.id), REGISTRY_IDS.slice(2, 8));
	// A registry rail carries its seeAll target (the registry id).
	const netflixTop10 = page1.page.find(r => r.id === 'netflixTop10');
	assert.equal(netflixTop10.seeAll, 'netflixTop10');
});

test('a registry rail whose items are all empty (failed source) is omitted', () => {
	const rows = fixtureRows();
	// Fail the `ukTv` rail (empty items) and everything after `documentaries`.
	for (const row of rows) {
		if (row.id === 'ukTv' || row.id === 'documentaries' || row.id === 'filmsAction') row.items = [];
	}
	// Walk the whole feed: no empty row is ever emitted, and it still ends.
	const seen = [];
	let cursor = null, done = false, pages = 0;
	while (!done) {
		const paging = cursor == null ? homeRowsPagingRequest({ rowsPage: pages }) : { ...homeRowsPagingRequest({ rowsPage: pages }), cursorRaw: cursor };
		const result = buildHomeRowsPage({ rows, paging });
		for (const row of result.page) seen.push(row.id);
		assert.ok(result.page.every(row => row.items.length > 0), 'an emitted row is never empty');
		done = result.rowsDone;
		cursor = result.rowsCursor;
		pages++;
	}
	assert.ok(!seen.includes('ukTv') && !seen.includes('documentaries') && !seen.includes('filmsAction'), 'failed rails are omitted');
	assert.ok(seen.includes('seriesCrime'), 'the next healthy rail is still emitted');
});

// --- registry exhausted -> rowsDone ------------------------------------
test('registry exhausted: rowsDone is true and the cursor is null at the end', () => {
	const rows = fixtureRows();
	let cursor = null, done = false, pages = 0, last = null;
	const collected = [];
	while (!done) {
		const paging = cursor == null ? homeRowsPagingRequest({ rowsPage: pages }) : { ...homeRowsPagingRequest({ rowsPage: pages }), cursorRaw: cursor };
		last = buildHomeRowsPage({ rows, paging });
		collected.push(...last.page.map(row => row.id));
		done = last.rowsDone;
		cursor = last.rowsCursor;
		pages++;
		assert.ok(pages < 100, 'the feed terminates');
	}
	assert.equal(last.rowsDone, true);
	assert.equal(last.rowsCursor, null);
	assert.equal(collected.length, TOTAL_FIXTURE_ROWS);
	assert.deepEqual(collected, [...HOME_FIXED_ROW_IDS, ...REGISTRY_IDS]);
	assert.equal(new Set(collected).size, collected.length, 'each category id appears at most once per cursor run');
});

// --- request parsing ----------------------------------------------------
test('a legacy request (no paging fields) is not treated as paged', () => {
	const parsed = homeRowsPagingRequest({ taste: { genres: [], exclude: [] }, favourites: [] });
	assert.equal(parsed.paging, false);
	assert.equal(parsed.rowsPage, 0);
	assert.deepEqual(parsed.excludeIds, []);
	assert.equal(parsed.minRating, null);
	assert.equal(parsed.docLanguage, null);
});

test('rowsPage is 0-based and rowsCursor alone also opts into paging', () => {
	assert.equal(homeRowsPagingRequest({ rowsPage: 0 }).paging, true);
	assert.equal(homeRowsPagingRequest({ rowsPage: 3 }).rowsPage, 3);
	assert.equal(homeRowsPagingRequest({ rowsCursor: encodeRowsCursor({ v: 1, p: 4, i: [] }) }).paging, true);
	assert.equal(homeRowsPagingRequest({ rowsPage: -1 }).error, 'Invalid home page.');
	assert.equal(homeRowsPagingRequest({ rowsPage: 1.5 }).error, 'Invalid home page.');
	assert.equal(homeRowsPagingRequest({ rowsPage: 'x' }).error, 'Invalid home page.');
});

test('excludeIds are lowercased, deduped and capped at 200; a non-array is rejected', () => {
	const ids = Array.from({ length: 250 }, (_, i) => 'ID-' + i);
	const parsed = homeRowsPagingRequest({ rowsPage: 0, excludeIds: ids });
	assert.equal(parsed.excludeIds.length, EXCLUDE_IDS_CAP);
	assert.equal(parsed.excludeIds[0], 'id-0');
	assert.equal(homeRowsPagingRequest({ rowsPage: 0, excludeIds: 'nope' }).error, 'Invalid excluded-title list.');
	assert.deepEqual(normalizeExcludeIds(['A', 'a', 'B']), ['a', 'b']);
});

test('minRating quantises to 0.5 steps and 0/absent means off', () => {
	assert.equal(quantizeMinRating(undefined), null);
	assert.equal(quantizeMinRating(null), null);
	assert.equal(quantizeMinRating(0), null);
	assert.equal(quantizeMinRating(6.0), 6);
	assert.equal(quantizeMinRating(6.2), 6);
	assert.equal(quantizeMinRating(6.3), 6.5);
	assert.equal(quantizeMinRating(6.5), 6.5);
	assert.equal(quantizeMinRating(7.7), 7.5);
	assert.equal(quantizeMinRating(10), 10);
	assert.equal(quantizeMinRating(11), 10); // clamped
	assert.equal(quantizeMinRating('nope'), null);
});

test('docLanguage normalises to ISO 639-1 or null; "" is no filter', () => {
	assert.equal(normalizeDocLanguage('en'), 'en');
	assert.equal(normalizeDocLanguage('EN'), 'en');
	assert.equal(normalizeDocLanguage(''), null);
	assert.equal(normalizeDocLanguage(null), null);
	assert.equal(normalizeDocLanguage('eng'), null);
	assert.equal(normalizeDocLanguage('e1'), null);
});

// --- memo-key segments (cache-key hygiene) -----------------------------
test('memo key segments are empty for a legacy/unfiltered request', () => {
	assert.deepEqual(homeRowsMemoKeySegments({ minRating: null, docLanguage: null }), []);
	assert.deepEqual(homeRowsMemoKeySegments({}), []);
});

test('memo key segments carry the quantised filter values', () => {
	assert.deepEqual(homeRowsMemoKeySegments({ minRating: 6.3, docLanguage: 'en' }), ['mr:6.5', 'dl:en']);
	assert.deepEqual(homeRowsMemoKeySegments({ minRating: 6.0 }), ['mr:6']);
	assert.deepEqual(homeRowsMemoKeySegments({ docLanguage: 'en' }), ['dl:en']);
	assert.deepEqual(homeRowsMemoKeySegments({ minRating: 0 }), []);
});

// --- item identity / dedupe --------------------------------------------
test('homeRowsItemKey is stable across local and streamed forms of one title', () => {
	const local = item('a1b2c3', 'Movie', { ProviderIds: { Tmdb: '123' } });
	const streamed = { Id: 'dispatch-movie-99', Type: 'Movie', ProviderIds: { Tmdb: '123' } };
	assert.equal(homeRowsItemKey(local), homeRowsItemKey(streamed));
});

test('isExcluded matches raw id and tmdb identities', () => {
	const excluded = new Set(['a1b2c3', 'tmdb:movie:123']);
	assert.equal(isExcluded(item('a1b2c3'), excluded), true);
	assert.equal(isExcluded(item('other', 'Movie', { ProviderIds: { Tmdb: '123' } }), excluded), true);
	assert.equal(isExcluded(item('untouched'), excluded), false);
});

test('homeCardView passes originalLanguage through and nulls it otherwise', () => {
	assert.equal(homeCardView({ Id: 'x', originalLanguage: 'en' }).originalLanguage, 'en');
	assert.equal(homeCardView({ Id: 'x', original_language: 'fr' }).originalLanguage, 'fr');
	assert.equal(homeCardView({ Id: 'x' }).originalLanguage, null);
	assert.deepEqual(filterRowItems([{ Id: 'x' }, { Id: 'y', originalLanguage: 'en' }], { docLanguage: 'en' }).map(i => i.Id), ['x', 'y']);
});

test('filterRowItems is conservative: unknown rating/language is kept', () => {
	const items = [
		{ Id: 'a', rating: 8 }, { Id: 'b', rating: 5 }, { Id: 'c' },
		{ Id: 'd', originalLanguage: 'en' }, { Id: 'e', originalLanguage: 'fr' }
	];
	assert.deepEqual(filterRowItems(items, { minRating: 7 }).map(i => i.Id), ['a', 'c', 'd', 'e']);
	assert.deepEqual(filterRowItems(items, { docLanguage: 'en' }).map(i => i.Id), ['a', 'b', 'c', 'd']);
});

// --- unknown rating is null, never 0 ------------------------------------
test('normalizeItemRating pins null, missing, empty string and a real 0 as four cases', () => {
	assert.equal(normalizeItemRating(null), null, 'null is unknown, not 0');
	assert.equal(normalizeItemRating(undefined), null, 'missing is unknown, not 0');
	assert.equal(normalizeItemRating(''), null, 'empty string is unknown, not 0');
	assert.equal(normalizeItemRating(0), 0, 'a genuine numeric 0 stays a real rating');
	assert.equal(normalizeItemRating('7.5'), 7.5);
	assert.equal(normalizeItemRating('nope'), null);
	assert.equal(normalizeItemRating(9.1), 9.1);
});

test('homeCardView coerces only true unknowns to null and keeps a real 0', () => {
	assert.equal(homeCardView({ Id: 'a', rating: null }).rating, null);
	assert.equal(homeCardView({ Id: 'b' }).rating, null);
	assert.equal(homeCardView({ Id: 'c', rating: '' }).rating, null);
	assert.equal(homeCardView({ Id: 'd', rating: 0 }).rating, 0);
	assert.equal(homeCardView({ Id: 'e', rating: 8.5 }).rating, 8.5);
});

test('a minRating keeps an unknown-rating card and drops a genuine 0', () => {
	const unknown = [
		{ Id: 'null', rating: null }, { Id: 'missing' }, { Id: 'empty', rating: '' }
	];
	// Unknown ratings are never treated as 0, so a minRating does not drop them.
	assert.deepEqual(filterRowItems(unknown, { minRating: 6 }).map(i => i.Id), ['null', 'missing', 'empty']);
	// A genuine 0 is a real (below-floor) rating, so it is dropped by minRating.
	const zero = [{ Id: 'zero', rating: 0 }];
	assert.deepEqual(filterRowItems(zero, { minRating: 6 }).map(i => i.Id), []);
	// With no floor, the genuine 0 is kept (as a real rating).
	assert.deepEqual(filterRowItems(zero, {}).map(i => i.Id), ['zero']);
	assert.equal(filterRowItems(zero, {})[0].rating, 0);
});

// --- cursor round-trip --------------------------------------------------
test('cursor round-trips and rejects garbage', () => {
	const cursor = encodeRowsCursor({ v: 3, p: 7, i: ['a', 'b'] });
	assert.deepEqual(decodeRowsCursor(cursor), { p: 7, i: ['a', 'b'] });
	assert.equal(decodeRowsCursor('not-a-cursor'), null);
	assert.equal(decodeRowsCursor(''), null);
	assert.equal(decodeRowsCursor(null), null);
	// Both older cursor versions are rejected so an in-flight index-based walk
	// (v2) or the first 4-rows-per-page walk (v1) can never resume wrongly.
	assert.equal(decodeRowsCursor(encodeRowsCursor({ v: 2, p: 0, i: [] })), null, 'the index-based cursor version is rejected');
	assert.equal(decodeRowsCursor(encodeRowsCursor({ v: 1, p: 0, i: [] })), null, 'an old cursor version is rejected');
});

// --- page boundaries ----------------------------------------------------
test('page 0 holds every personal row plus two registry rails', () => {
	const rows = fixtureRows();
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.equal(page0.page.length, HOME_FIXED_ROW_IDS.length + HOME_PAGE0_REGISTRY_RAILS);
	assert.equal(page0.rowsDone, false);
	assert.ok(page0.rowsCursor, 'a partial page returns a cursor');
});

test('a page is stable across a cursor round-trip (cursor stability)', () => {
	const rows = fixtureRows();
	const paging = homeRowsPagingRequest({ rowsPage: 0 });
	const first = buildHomeRowsPage({ rows, paging });
	const second = buildHomeRowsPage({ rows, paging: { ...paging, cursorRaw: first.rowsCursor, rowsPage: 1 } });
	const again = buildHomeRowsPage({ rows, paging: { ...paging, cursorRaw: first.rowsCursor, rowsPage: 1 } });
	assert.deepEqual(second.page, again.page);
	assert.equal(second.rowsCursor, again.rowsCursor);
	assert.deepEqual(second.page.map(r => r.id), REGISTRY_IDS.slice(2, 8));
});

test('total fixture size for a paged run: nothing lost, nothing duplicated', () => {
	const rows = fixtureRows();
	const expectedItems = rows.map(r => r.items.length).reduce((a, b) => a + b, 0);
	const seen = new Set();
	let cursor = null, done = false, pages = 0;
	while (!done) {
		const paging = cursor == null ? homeRowsPagingRequest({ rowsPage: pages }) : { ...homeRowsPagingRequest({ rowsPage: pages }), cursorRaw: cursor };
		const result = buildHomeRowsPage({ rows, paging });
		for (const row of result.page) for (const card of row.items) seen.add(homeRowsItemKey(card));
		done = result.rowsDone;
		cursor = result.rowsCursor;
		pages++;
	}
	assert.equal(seen.size, expectedItems, 'every card is emitted exactly once across the whole run');
});

// --- empty rows and dedupe ---------------------------------------------
test('a row whose items are all excluded is skipped and does not consume a slot', () => {
	const rows = fixtureRows();
	const excluded = rows[0].items.map(card => String(card.Id).toLowerCase());
	excluded.push(...rows[0].items.flatMap(card => itemDedupeKeys(card)));
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0, excludeIds: excluded }) });
	assert.ok(!page0.page.some(r => r.id === 'continue'), 'continue is omitted, not left empty');
	assert.equal(page0.page[0].id, 'newlyAvailable', 'the next fixed row moves up');
	// The skipped personal row is not padded: page 0 still ends with the two
	// registry rails after the remaining personal rows.
	assert.equal(page0.page.at(-1).id, 'newThisWeek');
});

test('a card excluded on page 0 never reappears on a later page', () => {
	const rows = fixtureRows();
	rows[0].items[0] = { ...rows[0].items[0], ProviderIds: { Tmdb: '999' } };
	rows[4].items[1] = { ...rows[4].items[1], ProviderIds: { Tmdb: '999' } };
	const excluded = ['tmdb:movie:999'];
	let cursor = null, done = false, pages = 0, hits = 0;
	while (!done) {
		const paging = cursor == null ? homeRowsPagingRequest({ rowsPage: pages, excludeIds: excluded }) : { ...homeRowsPagingRequest({ rowsPage: pages, excludeIds: excluded }), cursorRaw: cursor };
		const result = buildHomeRowsPage({ rows, paging });
		for (const row of result.page) for (const card of row.items) if (homeRowsItemKey(card) === 'Movie:tmdb:999') hits++;
		done = result.rowsDone;
		cursor = result.rowsCursor;
		pages++;
	}
	assert.equal(hits, 0, 'an excluded identity is deduped everywhere');
});

test('within-run dedupe stops a shared title appearing in two registry rails of one page', () => {
	const rows = fixtureRows();
	// trending (rows[6]) and newThisWeek (rows[7]) are the two registry rails of
	// page 0; a title shared between them is still emitted once.
	rows[6].items[0] = { ...rows[6].items[0], ProviderIds: { Tmdb: '111' } };
	rows[7].items[0] = { ...rows[7].items[0], ProviderIds: { Tmdb: '111' } };
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	const keys = page0.page.flatMap(r => r.items.map(homeRowsItemKey));
	assert.equal(new Set(keys).size, keys.length, 'no duplicate card within a page');
});

test('a title in both Continue and Favourites is carried by both personal rows', () => {
	const shared = item('shared-1', 'Movie', { ProviderIds: { Tmdb: '4242' } });
	const rows = [
		{ id: 'continue', title: 'Continue watching', items: [shared] },
		{ id: 'favourites', title: 'Your favourites', items: [shared] }
	];
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	const byId = Object.fromEntries(page0.page.map(r => [r.id, r.items.map(i => i.Id)]));
	// Continue may be replaced by a locally-computed shelf client-side, so a
	// title that also belongs in Favourites must not be stripped by Continue.
	assert.deepEqual(byId.continue, ['shared-1'], 'Continue carries the title');
	assert.deepEqual(byId.favourites, ['shared-1'], 'Favourites still carries the title');
});

test('items are capped at 12 per row', () => {
	const many = Array.from({ length: 20 }, (_, i) => item('cap-' + i));
	const rows = [{ id: 'continue', title: 'Continue watching', items: many }];
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.equal(page0.page[0].items.length, HOME_ROW_ITEMS);
});

// --- recordings count ---------------------------------------------------
test('recordingsCount distinguishes known-zero from unknown; never throws', async () => {
	assert.deepEqual(await recordingsCountResult(async () => []), { known: true, count: 0 });
	// A malformed (non-array) read is now unknown, matching the shared snapshot
	// and /api/recordings/count, so a broken source can never read as a known zero.
	assert.deepEqual(await recordingsCountResult(async () => null), { known: false });
	assert.deepEqual(await recordingsCountResult(async () => { throw new Error('Dispatcharr down'); }), { known: false });
	const list = [
		{ State: 'completed' }, { State: 'recording' }, { State: 'starting' },
		{ State: 'processing' }, { State: 'scheduled' }, { State: 'failed' }, { State: 'cancelled' }
	];
	assert.deepEqual(await recordingsCountResult(async () => list), { known: true, count: 5 });
});

// --- row shape ----------------------------------------------------------
test('a paged row carries exactly the contract fields', () => {
	const rows = [{ id: 'continue', title: 'Continue watching', subLabel: 'Because you watched X', seeAll: 'continue', items: [item('x')] }];
	const page0 = buildHomeRowsPage({ rows, paging: homeRowsPagingRequest({ rowsPage: 0 }) });
	assert.deepEqual(Object.keys(page0.page[0]).sort(), ['id', 'items', 'seeAll', 'subLabel', 'title']);
	assert.deepEqual(Object.keys(page0.page[0].items[0]).sort().filter(k => k === 'rating' || k === 'originalLanguage'), ['originalLanguage', 'rating']);
	assert.equal(page0.page[0].items[0].rating, null);
	assert.equal(page0.page[0].items[0].originalLanguage, null);
});
