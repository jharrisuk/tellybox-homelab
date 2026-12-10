// rating-normaliser — one canonical rating, two callers.
//
// `vod-metadata.normalizeRating` (the 0-10 value) and
// `discovery-feeds.canonicalRating` (the value plus the winning source's vote
// count) both delegate to the single `ratingSource` normaliser, so precedence
// (TMDB -> IMDb -> Trakt -> Rotten Tomatoes) and 0-10 scaling are decided in
// exactly one place. This suite pins the two paths agree, and that a Rotten
// Tomatoes entry with no vote count is unknown.
//
// Run: node --test server/test/rating-normaliser.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRating, RATING_VOTE_FLOOR } from '../vod-metadata.mjs';
import { canonicalRating } from '../discovery-feeds.mjs';

test('normalizeRating and canonicalRating share one normaliser (precedence + scaling)', () => {
	const ratings = [
		{ source: 'IMDb', value: 8.0, max: 10, votes: 500 },
		{ source: 'TMDB', value: 7.2, max: 10, votes: 500 },
		{ source: 'Rotten Tomatoes', value: 85, max: 100, votes: 300 },
		{ source: 'Trakt', value: 8, max: 10, votes: 300 }
	];
	assert.equal(normalizeRating(ratings), 7.2);
	assert.deepEqual(canonicalRating({ ratings }), { value: 7.2, votes: 500 });
});

test('both paths agree: canonicalRating.value equals normalizeRating at or above the floor', () => {
	const ratings = [
		{ source: 'TMDB', value: 8.6, max: 10, votes: 400 },
		{ source: 'IMDb', value: 9.0, max: 10, votes: 400 }
	];
	assert.equal(normalizeRating(ratings), canonicalRating({ ratings }).value);
});

test('below the vote floor: normalizeRating is null, canonicalRating still reports votes', () => {
	const ratings = [{ source: 'TMDB', value: 9, max: 10, votes: 10 }];
	assert.equal(normalizeRating(ratings), null);
	// The reported value/votes let a caller apply its own floor (ratingAllows
	// uses 25, the UK-TV rail uses 50).
	assert.deepEqual(canonicalRating({ ratings }), { value: 9, votes: 10 });
});

test('Rotten Tomatoes without a vote count is unknown, never 0', () => {
	assert.equal(normalizeRating([{ source: 'Rotten Tomatoes', value: 90, max: 100 }]), null);
	assert.equal(normalizeRating([{ source: 'Rotten Tomatoes', value: 90, max: 100, votes: 0 }]), null);
	// canonicalRating reports it with 0 votes, so any vote floor drops it.
	assert.deepEqual(canonicalRating({ ratings: [{ source: 'Rotten Tomatoes', value: 90, max: 100 }] }), { value: 9, votes: 0 });
});

test('RATING_VOTE_FLOOR is the inclusion boundary', () => {
	assert.equal(normalizeRating([{ source: 'TMDB', value: 8, max: 10, votes: RATING_VOTE_FLOOR - 1 }]), null);
	assert.equal(normalizeRating([{ source: 'TMDB', value: 8, max: 10, votes: RATING_VOTE_FLOOR }]), 8);
});
