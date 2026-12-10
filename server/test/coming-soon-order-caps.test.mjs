// coming-soon-order-caps — release partition order, the 12-item cap, and the
// "later" meaning.
//
// `newlyAvailable` is newest-first (most recently released at the head);
// `thisWeek` and `later` stay soonest-first. Each of the three buckets is
// capped at COMING_BUCKET_MAX, and a title never moves between buckets because
// of the cap — the buckets stay disjoint.
//
// Run: node --test server/test/coming-soon-order-caps.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { partitionComingSoon, COMING_BUCKET_MAX } from '../coming-soon.mjs';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();

function movie(id, { released = true, library = null, offsetDays }) {
	return {
		type: 'movie', id, title: 'Film ' + id,
		date: iso(NOW + offsetDays * 86400000),
		released,
		...(library ? { library } : {})
	};
}
function series(id, { released = false, library = null, offsetDays }) {
	return {
		type: 'tv', id, title: 'Show ' + id,
		date: iso(NOW + offsetDays * 86400000),
		released,
		...(library ? { library } : {})
	};
}

test('newlyAvailable is newest first', () => {
	const items = {
		movies: [
			movie(1, { released: true, library: { id: 'a' }, offsetDays: -10 }),
			movie(2, { released: true, library: { id: 'b' }, offsetDays: -1 }),
			movie(3, { released: true, library: { id: 'c' }, offsetDays: -5 })
		]
	};
	const { newlyAvailable } = partitionComingSoon(items);
	assert.deepEqual(newlyAvailable.map(i => i.id), [2, 3, 1], 'most recently released first');
});

test('thisWeek and later keep their ascending release order', () => {
	const { thisWeek, later } = partitionComingSoon({
		tv: [series(10, { released: false, offsetDays: 5 }), series(11, { released: false, offsetDays: 1 })],
		movies: [movie(20, { released: true, offsetDays: -4 }), movie(21, { released: true, offsetDays: -1 })]
	});
	assert.deepEqual(thisWeek.map(i => i.id), [11, 10], 'thisWeek: soonest first');
	assert.deepEqual(later.map(i => i.id), [20, 21], 'later: ascending release date');
});

test('each bucket is capped at COMING_BUCKET_MAX', () => {
	const released = Array.from({ length: COMING_BUCKET_MAX + 5 }, (_, i) => movie(i, { released: true, library: { id: 'm' + i }, offsetDays: -(i + 1) }));
	const future = Array.from({ length: COMING_BUCKET_MAX + 5 }, (_, i) => series(i, { released: false, offsetDays: i + 1 }));
	const unplayable = Array.from({ length: COMING_BUCKET_MAX + 5 }, (_, i) => movie(100 + i, { released: true, offsetDays: -(i + 1) }));
	const { newlyAvailable, thisWeek, later } = partitionComingSoon({ tv: future, movies: [...released, ...unplayable] });
	assert.equal(newlyAvailable.length, COMING_BUCKET_MAX);
	assert.equal(thisWeek.length, COMING_BUCKET_MAX);
	assert.equal(later.length, COMING_BUCKET_MAX);
});

test('the cap narrows a bucket without moving titles between buckets (disjoint)', () => {
	const released = Array.from({ length: 20 }, (_, i) => movie(i, { released: true, library: { id: 'm' + i }, offsetDays: -(i + 1) }));
	const unplayable = Array.from({ length: 20 }, (_, i) => movie(100 + i, { released: true, offsetDays: -(i + 1) }));
	const { newlyAvailable, thisWeek, later } = partitionComingSoon({ movies: [...released, ...unplayable] });
	const allIds = [...newlyAvailable, ...thisWeek, ...later].map(i => i.id);
	assert.equal(new Set(allIds).size, allIds.length, 'no title appears in two buckets');
	// The library gate, not the cap, decides the bucket.
	assert.ok(newlyAvailable.every(i => i.library && typeof i.library === 'object'));
	assert.ok(later.every(i => !(i.library && typeof i.library === 'object')));
});

test('later means released but no local copy, even if released long ago', () => {
	const items = { movies: [movie(50, { released: true, offsetDays: -90 })] }; // released 3 months ago
	const { newlyAvailable, thisWeek, later } = partitionComingSoon(items);
	assert.equal(newlyAvailable.length, 0);
	assert.equal(thisWeek.length, 0);
	assert.deepEqual(later.map(i => i.id), [50], 'a long-released, unlinked title lands in later, never thisWeek');
});
