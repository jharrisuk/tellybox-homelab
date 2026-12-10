import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createVodMetadata, metadataView, normalizeRating } from '../vod-metadata.mjs';
import { sanitizePublicItem, createDiscoverCache } from '../discover-cache.mjs';
import { createSeerr, mediaView } from '../seerr.mjs';
import { quantizeMinRating, homeCardView } from '../home-rows.mjs';
import { ratingAllows, languageAllows, discoverFilters, filterFields } from '../discovery-feeds.mjs';

const movie = { Id: 'dispatch-movie-20', Name: 'Provider title', Type: 'Movie', Source: 'streamed', Provider: 'Provider A', ProviderIds: { Tmdb: '55' }, VodIds: [20] };
const detail = { id: 55, title: 'Metadata title', overview: 'A proper description', releaseDate: '2026-09-12', voteAverage: 8.34, voteCount: 901, runtime: 95, originalLanguage: 'EN', genres: [{ name: 'Documentary' }], posterPath: '/poster.jpg', backdropPath: '/backdrop.jpg' };

// --- S4: language through the metadata layer ---------------------------------

test('CACHE_SCHEMA 3 discards schema 2 entries and reuses schema 3 entries', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-schema-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));

	// An old (schema 2) snapshot is discarded rather than silently reused.
	const oldFile = path.join(directory, 'old.json');
	writeFileSync(oldFile, JSON.stringify([['movie/55', { schema: 2, time: Date.now(), retry: Date.now() + 7 * 86400000, data: { Overview: 'Stale', originalLanguage: null } }]]));
	let calls = 0;
	const oldService = createVodMetadata({ file: oldFile, lookup: async () => { calls++; return detail; } });
	const [refreshed] = await oldService.enrich([movie]);
	assert.equal(calls, 1, 'a schema 2 entry is refreshed, not served');
	assert.equal(refreshed.Overview, detail.overview);
	assert.equal(refreshed.originalLanguage, 'en');

	// A new (schema 3) entry is reused without an upstream lookup.
	const newFile = path.join(directory, 'new.json');
	writeFileSync(newFile, JSON.stringify([['movie/55', { schema: 3, time: Date.now(), retry: Date.now() + 7 * 86400000, data: metadataView(detail, 'movie', 55) }]]));
	let reused = 0;
	const newService = createVodMetadata({ file: newFile, lookup: async () => { reused++; return detail; } });
	const [kept] = await newService.enrich([movie]);
	assert.equal(reused, 0, 'a schema 3 entry is reused, not refetched');
	assert.equal(kept.originalLanguage, 'en');
	assert.equal(kept.rating, 8.3);
});

test('originalLanguage survives the discover-cache allowlist, unknown stays null not empty', () => {
	const kept = sanitizePublicItem({ id: 1, type: 'movie', title: 'T', originalLanguage: 'en', ratings: [] });
	assert.equal(kept.originalLanguage, 'en');

	// Unknown language survives as null, never coerced to ''.
	for (const value of [null, undefined, '', 'English', 'e', 'EN', 'en-US']) {
		const item = sanitizePublicItem({ id: 2, type: 'movie', title: 'T', originalLanguage: value, ratings: [] });
		assert.equal(item.originalLanguage, null, `originalLanguage ${String(value)} must sanitize to null`);
	}

	// The full mediaView -> sanitizer round trip preserves a real code.
	assert.equal(sanitizePublicItem(mediaView({ id: 3, mediaType: 'movie', title: 'T', originalLanguage: 'fr' })).originalLanguage, 'fr');
});

test('metadataView carries originalLanguage (null when unknown) and never guesses it', () => {
	assert.equal(metadataView({ id: 55, overview: '', releaseDate: '2026-01-01', voteAverage: 7.2, voteCount: 100, originalLanguage: 'EN' }, 'movie', 55).originalLanguage, 'en');
	assert.equal(metadataView({ id: 56, overview: '', releaseDate: '2026-01-01', voteAverage: 7.2, voteCount: 100 }, 'movie', 56).originalLanguage, null);
	assert.equal(metadataView({ id: 57, overview: '', releaseDate: '2026-01-01', voteAverage: 7.2, voteCount: 100, originalLanguage: 'en-US' }, 'movie', 57).originalLanguage, null);
});

// --- S5: one canonical rating ------------------------------------------------

test('normalizeRating prefers TMDB over IMDb and scales every source to 0-10', () => {
	// IMDb sits first in the array, but TMDB wins by precedence.
	assert.equal(normalizeRating([
		{ source: 'IMDb', value: 8.0, max: 10, votes: 500 },
		{ source: 'TMDB', value: 7.0, max: 10, votes: 500 }
	]), 7.0);
	assert.equal(normalizeRating([{ source: 'Rotten Tomatoes', value: 85, max: 100, votes: 100 }]), 8.5);
	assert.equal(normalizeRating([{ source: 'Trakt', value: 9.5, max: 10, votes: 100 }]), 9.5);
});

test('normalizeRating is null for provider-only, low-vote and unknown ratings', () => {
	assert.equal(normalizeRating(undefined), null);
	assert.equal(normalizeRating([]), null);
	assert.equal(normalizeRating([{ source: 'Private Tracker', value: 9, max: 10, votes: 100 }]), null);
	assert.equal(normalizeRating([{ source: 'TMDB', value: 9, max: 10, votes: 10 }]), null); // below the 25-vote floor
	// 10-point clamp (defensive; score() normally rejects value > max).
	assert.equal(normalizeRating([{ source: 'TMDB', value: 12, max: 10, votes: 100 }]), 10);
	assert.equal(normalizeRating([{ source: 'Rotten Tomatoes', value: 100, max: 100, votes: 100 }]), 10);
});

test('mediaView emits the canonical rating only when known, never a 0', () => {
	const rated = mediaView({ id: 1, mediaType: 'movie', title: 'Film', voteAverage: 7.8, voteCount: 300, originalLanguage: 'fr', posterPath: '/p.jpg' });
	assert.equal(rated.rating, 7.8);
	assert.equal(rated.originalLanguage, 'fr');
	assert.equal(rated.ratings[0].source, 'TMDB');

	const unrated = mediaView({ id: 2, mediaType: 'movie', title: 'Film', posterPath: '/p.jpg' });
	assert.equal('rating' in unrated, false);
	assert.equal(JSON.stringify(unrated).includes('"rating"'), false);
	assert.equal(unrated.originalLanguage, null);

	const lowVotes = mediaView({ id: 3, mediaType: 'movie', title: 'Film', voteAverage: 9, voteCount: 4 });
	assert.equal('rating' in lowVotes, false);
});

test('homeCardView carries a known rating through and turns unknown into null, never 0', () => {
	assert.equal(homeCardView({ id: 'x', rating: 7.5 }).rating, 7.5);
	assert.equal(homeCardView({ id: 'x' }).rating, null);
	// mediaView never emits rating: null, so homeCardView never sees a null it would coerce to 0.
	assert.equal(homeCardView(mediaView({ id: 9, mediaType: 'movie', title: 'No rating' })).rating, null);
});

test('minRating quantisation rounds 6.4 to 6.5 and 6.2 to 6.0 against the same 0-10 scale', () => {
	assert.equal(quantizeMinRating(6.4), 6.5);
	assert.equal(quantizeMinRating(6.2), 6.0);
	assert.equal(quantizeMinRating(6.5), 6.5);
	assert.equal(quantizeMinRating(0), null);
	assert.equal(quantizeMinRating(undefined), null);

	// The canonical rating shares the 0-10 scale, so a 6.4 title passes a 6.0
	// floor and fails a 6.5 floor through the same normalisation.
	assert.equal(normalizeRating([{ source: 'TMDB', value: 6.4, max: 10, votes: 100 }]), 6.4);
	const item = { ratings: [{ source: 'TMDB', value: 6.4, max: 10, votes: 100 }] };
	assert.equal(ratingAllows(item, 6.0), true);
	assert.equal(ratingAllows(item, 6.5), false);
});

test('no-parameter discover filters behave exactly as before this change', () => {
	const filters = discoverFilters({});
	assert.deepEqual(filters, { minRating: 0, docLanguage: '', strictLanguage: false });
	assert.deepEqual(filterFields(filters), {});
	assert.equal(ratingAllows({ ratings: [{ source: 'TMDB', value: 6, max: 10, votes: 100 }] }, 0), true);
	assert.equal(languageAllows({ originalLanguage: 'fr' }, ''), true);
});

// --- integration: the discover cache keeps language and rating on a hit ------

test('a discover cache hit preserves originalLanguage and the canonical rating', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-hit-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const clock = { t: Date.UTC(2026, 0, 15), now: () => clock.t };
	const cache = createDiscoverCache({ file: path.join(directory, 'snapshot.json'), now: clock.now, staleMs: 5000, maxStaleMs: 10000, schema: 's', sourceKey: 'A' });
	const service = createSeerr({
		config: () => ({ url: 'http://seerr.test', key: 'synthetic' }),
		discoverCache: cache,
		enrich: async items => items,
		fetcher: async () => Response.json({ page: 1, totalPages: 1, results: [{ id: 1, mediaType: 'movie', title: 'Film', originalLanguage: 'fr', voteAverage: 7.4, voteCount: 120 }] })
	});
	const miss = await service.browse('', 1, 'movie', 'popular');
	assert.equal(miss.cacheState, 'miss');
	assert.equal(miss.items[0].originalLanguage, 'fr');
	assert.equal(miss.items[0].rating, 7.4);

	const hit = await service.browse('', 1, 'movie', 'popular');
	assert.equal(hit.cacheState, 'fresh');
	assert.equal(hit.items[0].originalLanguage, 'fr');
	assert.equal(hit.items[0].rating, 7.4);
});
