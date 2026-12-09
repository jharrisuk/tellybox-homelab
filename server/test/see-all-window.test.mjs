// see-all-window — ukTv, highRated and provider See-all pages use the same
// stable 30-item window as genres: no 12 cap on a See-all page, no gaps, no
// duplicates, honest page/pages metadata, and a provider that merges films and
// series never returns more than the contracted 30 items.
//
// Run: node --test server/test/see-all-window.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryFeeds, SEE_ALL_PAGE_SIZE } from '../discovery-feeds.mjs';
import { mediaView } from '../seerr.mjs';

const UPSTREAM = 20;

const dateFor = id => new Date(Date.UTC(2026, 0, 1) - id * 86400000).toISOString().slice(0, 10);

// A fake Seerr discover backend with `movies` films and `tv` series, each paged
// at UPSTREAM items. Items are deterministic and date-ordered by id, so the
// merged provider order (date desc) is stable across requests.
function makeCall({ movies = 80, tv = 80 }) {
	return async route => {
		const url = new URL(route, 'https://test');
		const page = Number(url.searchParams.get('page') || 1);
		const isTv = url.pathname === '/discover/tv';
		const total = isTv ? tv : movies;
		const pages = Math.max(1, Math.ceil(total / UPSTREAM));
		const start = (page - 1) * UPSTREAM;
		const count = Math.max(0, Math.min(UPSTREAM, total - start));
		const results = [];
		for (let i = 0; i < count; i++) {
			const id = start + i + 1;
			results.push(isTv
				? { id, mediaType: 'tv', name: 'TV ' + id, genreIds: [18], originCountry: ['GB'], voteAverage: 8, voteCount: 100, firstAirDate: dateFor(id), originalLanguage: 'en' }
				: { id, mediaType: 'movie', title: 'Film ' + id, genreIds: [18], voteAverage: 7.5, voteCount: 100, releaseDate: dateFor(id), originalLanguage: 'en' });
		}
		return { page, totalPages: pages, results };
	};
}

const feeds = (call, extra = {}) => createDiscoveryFeeds({ call, view: mediaView, enrich: async items => items, chartUkTv: async () => [], ...extra });

const keyOf = item => item.type + ':' + item.id;
const assertNoGapNoDup = (pages, total) => {
	const ids = pages.flatMap(page => page.items.map(keyOf));
	assert.equal(new Set(ids).size, ids.length, 'no duplicates across pages');
	assert.equal(ids.length, total, 'every item exactly once, no gaps');
};

test('ukTv See-all returns a full 30-item page with no gaps or duplicates', async () => {
	const s = feeds(makeCall({ tv: 70, movies: 0 }));
	const p1 = await s.categoryPage('ukTv', { page: 1 });
	const p2 = await s.categoryPage('ukTv', { page: 2 });
	const p3 = await s.categoryPage('ukTv', { page: 3 });

	assert.equal(p1.items.length, SEE_ALL_PAGE_SIZE, 'page 1 is a full 30, never the rail cap of 12');
	assert.equal(p2.items.length, SEE_ALL_PAGE_SIZE);
	assert.equal(p3.items.length, 70 - 2 * SEE_ALL_PAGE_SIZE, 'the last page is short');
	assert.equal(p3.pages, 3, 'the page count is reported honestly');
	assertNoGapNoDup([p1, p2, p3], 70);
});

test('highRated See-all paginates into stable 30-item windows', async () => {
	// The high-rated rail reads one upstream page of films and one of series
	// (20 + 20 = 40 titles); the See-all windows that deterministic list into
	// 30-item pages with honest metadata instead of one unpaged 40-item page.
	const s = feeds(makeCall({ movies: 40, tv: 40 }));
	const p1 = await s.categoryPage('highRated', { page: 1 });
	const p2 = await s.categoryPage('highRated', { page: 2 });

	assert.equal(p1.items.length, SEE_ALL_PAGE_SIZE);
	assert.equal(p2.items.length, 40 - SEE_ALL_PAGE_SIZE, 'the last page is short');
	assert.equal(p2.pages, 2, 'the page count matches the 30-item window');
	assertNoGapNoDup([p1, p2], 40);
});

test('a provider See-all that merges films and series never exceeds 30 and stays honest', async () => {
	const s = feeds(makeCall({ movies: 40, tv: 40 }));
	const p1 = await s.categoryPage('providerNetflix', { page: 1 });
	const p2 = await s.categoryPage('providerNetflix', { page: 2 });
	const p3 = await s.categoryPage('providerNetflix', { page: 3 });

	assert.ok(p1.items.length <= SEE_ALL_PAGE_SIZE, 'a merged provider page never exceeds the contracted 30');
	assert.equal(p1.items.length, SEE_ALL_PAGE_SIZE);
	assert.equal(p2.items.length, SEE_ALL_PAGE_SIZE);
	assert.equal(p3.items.length, 80 - 2 * SEE_ALL_PAGE_SIZE);
	assert.equal(p3.pages, 3, 'page metadata matches the 30-item window');
	assertNoGapNoDup([p1, p2, p3], 80);
});

test('the provider home rail stays capped at 12 while the See-all is full', async () => {
	const s = feeds(makeCall({ movies: 40, tv: 40 }));
	const rail = await s.categoryRail('providerNetflix', { page: 1 });
	assert.equal(rail.items.length, 12, 'the home rail is a presentation cap');
	const page = await s.categoryPage('providerNetflix', { page: 1 });
	assert.equal(page.items.length, SEE_ALL_PAGE_SIZE, 'the See-all page is full');
});
