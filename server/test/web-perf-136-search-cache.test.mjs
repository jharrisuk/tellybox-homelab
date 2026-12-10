/* Release 136 web performance: bounded public search memo.
 *
 * The important property is isolation: the cache may only ever hold a response
 * that does not depend on the viewer. A viewer-scoped response must fail
 * closed and can never be read by a different viewer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createSearchCache, normalizeSearchQuery, searchCacheKey,
	SEARCH_CACHE_TTL_MS, SEARCH_CACHE_MAX,
} from '../search-cache.mjs';

function clock(start = 1_000_000) {
	let value = start;
	const now = () => value;
	now.advance = ms => { value += ms; };
	return now;
}

test('the key is the normalised public query only', () => {
	const key = searchCacheKey({ q: '  Star ', scope: 'available', type: 'all', page: 1 });
	assert.equal(key, searchCacheKey({ q: 'star', type: 'all', page: '1', start: 0 }));
	// Case and surrounding whitespace cannot create two entries.
	assert.deepEqual(normalizeSearchQuery({ q: ' Star ', type: 'movie', page: 2, start: 60 }),
		{ q: 'star', scope: 'available', type: 'movie', page: 2, start: 60 });
	// Viewer data is never part of the key.
	assert.equal(searchCacheKey({ q: 'star', viewer: 'person-a', token: 'secret' }),
		searchCacheKey({ q: 'star', viewer: 'person-b' }));
});

test('a hit inside the TTL, a miss after it, and a bounded size', () => {
	const now = clock();
	const cache = createSearchCache({ ttlMs: 60_000, maxEntries: 3, now });
	assert.equal(cache.set({ q: 'star' }, { items: [1] }, { shared: true }), true);
	assert.deepEqual(cache.get({ q: 'star' }), { items: [1] });

	now.advance(SEARCH_CACHE_TTL_MS - 1);
	assert.deepEqual(cache.get({ q: 'star' }), { items: [1] }, 'still inside the TTL');
	now.advance(2);
	assert.equal(cache.get({ q: 'star' }), undefined, 'expired after the TTL');

	for (const q of ['a', 'b', 'c', 'd', 'e']) cache.set({ q }, { q }, { shared: true });
	assert.ok(cache.size <= 3, 'evicts down to the configured bound');
	assert.ok(cache.size <= SEARCH_CACHE_MAX);
});

test('an invalid or empty query is never stored', () => {
	const cache = createSearchCache({ now: clock() });
	assert.equal(cache.set({ q: '' }, { items: [] }, { shared: true }), false);
	assert.equal(cache.set({ q: 'x'.repeat(201) }, { items: [] }, { shared: true }), false);
	assert.equal(cache.set({ q: 'star', page: 0 }, { items: [] }, { shared: true }), false);
	assert.equal(cache.set({ q: 'star', start: -1 }, { items: [] }, { shared: true }), false);
	assert.equal(cache.size, 0);
});

test('a viewer-scoped result is never stored, so another viewer cannot read it', async () => {
	const cache = createSearchCache({ now: clock() });
	// Same public query for both viewers.
	const query = { q: 'star' };
	async function searchFor(viewer) {
		const hit = cache.get(query);
		if (hit !== undefined) return hit;
		// A deliberately viewer-dependent result. This is what the rule forbids
		// caching; the route that produced it must pass shared:false.
		const viewerScoped = viewer === 'admin' ? { items: ['admin-only-title'] } : { items: [] };
		cache.set(query, viewerScoped, { shared: false });
		return viewerScoped;
	}
	assert.deepEqual((await searchFor('admin')).items, ['admin-only-title']);
	assert.deepEqual((await searchFor('guest')).items, [], 'the guest never receives the admin result');
	assert.equal(cache.size, 0, 'nothing viewer-scoped was retained');

	// The real route calls globalSearch(query), which takes no viewer, account or
	// capability. That public result may be shared between viewers by design.
	cache.set(query, { items: ['public-title'] }, { shared: true });
	assert.deepEqual(cache.get(query), { items: ['public-title'] });
});

test('distinct scopes, types, pages and starts do not collide', () => {
	const cache = createSearchCache({ now: clock() });
	const variants = [
		{ q: 'star', scope: 'available' }, { q: 'star', scope: 'more' },
		{ q: 'star', type: 'movie' }, { q: 'star', type: 'tv' },
		{ q: 'star', page: 2 }, { q: 'star', start: 60 },
	];
	variants.forEach((query, index) => cache.set(query, { index }, { shared: true }));
	variants.forEach((query, index) => assert.deepEqual(cache.get(query), { index }));
	assert.equal(cache.size, variants.length);
});

test('the key lower-cases with String#toLowerCase, matching the search implementation', () => {
	// Turkish dotted/dotless I: a locale fold maps 'I' to 'ı', which would let
	// two distinct search terms share one cache key. Plain toLowerCase keeps
	// them apart, exactly as the catalogue search does.
	assert.equal(normalizeSearchQuery({ q: 'I' }).q, 'i');
	assert.equal(normalizeSearchQuery({ q: 'ı' }).q, 'ı');
	assert.notEqual(searchCacheKey({ q: 'I' }), searchCacheKey({ q: 'ı' }));
	assert.notEqual(searchCacheKey({ q: 'İSTANBUL' }), searchCacheKey({ q: 'istanbul' }));
	assert.equal(searchCacheKey({ q: 'STAR' }), searchCacheKey({ q: 'star' }));
});
