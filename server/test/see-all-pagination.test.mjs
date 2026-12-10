// see-all-pagination — a paged category returns a full page with no slicing.
//
// `categoryRail` used to slice every response to 12 items *after* fetching, so
// a See-all page 2 skipped whatever the slice dropped. The See-all landing now
// goes through `categoryPage`, which returns a full page of SEE_ALL_PAGE_SIZE
// items (fetched across upstream pages) with no post-pagination slicing, while
// the home rail stays capped at 12 where the row is built.
//
// Run: node --test server/test/see-all-pagination.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryFeeds, SEE_ALL_PAGE_SIZE } from '../discovery-feeds.mjs';
import { mediaView } from '../seerr.mjs';

// 70 items across 4 upstream pages (20+20+20+10), like TMDB's fixed page size.
const TOTAL = 70;
const UPSTREAM = 20;
const upstreamResults = page => {
	const start = (page - 1) * UPSTREAM + 1;
	const count = Math.max(0, Math.min(UPSTREAM, TOTAL - (page - 1) * UPSTREAM));
	return Array.from({ length: count }, (_, i) => {
		const id = start + i;
		return { id, mediaType: 'movie', title: 'Film ' + id, genreIds: [18], voteAverage: 7, voteCount: 100, releaseDate: '2020-01-01', originalLanguage: 'en' };
	});
};
const service = () => createDiscoveryFeeds({
	call: async route => {
		const page = Number(new URL(route, 'https://test').searchParams.get('page') || 1);
		return { page, totalPages: Math.ceil(TOTAL / UPSTREAM), results: upstreamResults(page) };
	},
	view: mediaView,
	enrich: async items => items
});

test('a paged category returns a full page with no gaps or duplicates', async () => {
	const s = service();
	const page1 = await s.categoryPage('filmsAction', { page: 1 });
	const page2 = await s.categoryPage('filmsAction', { page: 2 });
	const page3 = await s.categoryPage('filmsAction', { page: 3 });

	assert.equal(page1.items.length, SEE_ALL_PAGE_SIZE);
	assert.equal(page2.items.length, SEE_ALL_PAGE_SIZE);
	assert.equal(page3.items.length, TOTAL - 2 * SEE_ALL_PAGE_SIZE, 'the last page is short');

	const ids = [...page1.items, ...page2.items, ...page3.items].map(item => item.id);
	assert.equal(new Set(ids).size, ids.length, 'no duplicates across pages');
	assert.deepEqual(ids, Array.from({ length: TOTAL }, (_, i) => i + 1), 'every item exactly once, in order, no gaps');
	assert.equal(page3.pages, 3, 'the page count is reported honestly');
});

test('the home rail stays capped at 12 cards', async () => {
	const s = service();
	const rail = await s.categoryRail('filmsAction', { page: 1 });
	assert.equal(rail.items.length, 12, 'the home rail is a presentation cap');
});
