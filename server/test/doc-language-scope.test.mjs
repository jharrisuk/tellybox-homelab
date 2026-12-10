// doc-language-scope — `docLanguage` is a documentaries-only filter.
//
// Codex's 0.26.90 client exposed that the documentary-language setting was
// applied to general Home and Discover content, dropping unrelated non-English
// titles everywhere. `docLanguage` must only influence the `documentaries`
// rail and the `documentaries` registry category (and its See-all); every other
// category, general browse, and all six personal rows ignore it entirely.
//
// Run: node --test server/test/doc-language-scope.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryFeeds } from '../discovery-feeds.mjs';
import { createSeerr, mediaView } from '../seerr.mjs';

// A catalogue item whose original language is foreign.
const fr = id => ({ id, mediaType: 'movie', title: 'Film ' + id, genreIds: [18], voteAverage: 8, voteCount: 100, releaseDate: '2020-01-01', originalLanguage: 'fr' });

test('docLanguage filters the documentaries genre rail but not a general genre rail', async () => {
	const service = createDiscoveryFeeds({
		call: async () => ({ page: 1, totalPages: 1, results: [fr(1), fr(2)] }),
		view: mediaView,
		enrich: async items => items
	});
	// A general genre rail ignores docLanguage: both French titles survive.
	const drama = await service.category('Drama', 'movie', 1, 'popular', false, { docLanguage: 'en' });
	assert.deepEqual(drama.items.map(i => i.id), [1, 2], 'a general genre rail keeps non-English titles');
	// The documentaries rail filters them out.
	const docs = await service.category('Documentary', 'movie', 1, 'popular', false, { docLanguage: 'en' });
	assert.deepEqual(docs.items.map(i => i.id), [], 'the documentaries rail drops non-English titles');
});

test('the documentaries See-all filters, a general See-all does not', async () => {
	const service = createDiscoveryFeeds({
		call: async () => ({ page: 1, totalPages: 1, results: [fr(1), fr(2)] }),
		view: mediaView,
		enrich: async items => items
	});
	const docs = await service.categoryRail('documentaries', { page: 1, docLanguage: 'en' });
	assert.deepEqual(docs.items.map(i => i.id), [], 'documentaries See-all filters by language');
	const action = await service.categoryRail('filmsAction', { page: 1, docLanguage: 'en' });
	assert.deepEqual(action.items.map(i => i.id), [1, 2], 'a general See-all ignores the language');
});

test('general browse ignores docLanguage entirely', async () => {
	const service = createSeerr({
		config: () => ({ url: 'http://seerr.test', key: 'k' }),
		fetcher: async () => Response.json({ page: 1, totalPages: 1, results: [fr(1), fr(2)] }),
		enrich: async items => items
	});
	const result = await service.browse('', 1, 'movie', 'popular', false, { docLanguage: 'en' });
	assert.deepEqual(result.items.map(i => i.id), [1, 2], 'browse keeps non-English titles');
});

test('an empty docLanguage changes nothing', async () => {
	const service = createDiscoveryFeeds({
		call: async () => ({ page: 1, totalPages: 1, results: [fr(1)] }),
		view: mediaView,
		enrich: async items => items
	});
	const docs = await service.category('Documentary', 'movie', 1, 'popular', false, { docLanguage: '' });
	assert.deepEqual(docs.items.map(i => i.id), [1], 'no docLanguage means no filter');
});
