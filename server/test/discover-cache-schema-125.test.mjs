// discover-cache-schema-125 — the public-cache schema bump invalidates stale
// snapshots once instead of serving them until TTL.
//
// Pre-0.26.125 persisted snapshots carry schema `discover-128b` and lack
// `originalLanguage` (and the canonical rating). The production identifier is
// now `discover-128c`, so on startup a persisted file written under the old
// schema no longer matches and is ignored, never replayed.
//
// Run: node --test server/test/discover-cache-schema-125.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDiscoverCache } from '../discover-cache.mjs';
import { DISCOVER_CACHE_SCHEMA } from '../seerr.mjs';

const row = (id, extra = {}) => ({ id, type: 'movie', title: 'Title ' + id, overview: '', poster: '/poster.jpg', date: '2025-01-01', genres: ['Drama'], ratings: [], ...extra });
const page = (...items) => ({ page: 1, pages: 1, items });

test('a pre-0.26.125 (discover-128b) snapshot is ignored, not reused', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'discover-schema-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'snapshot.json');
	const clock = { t: Date.UTC(2026, 0, 15), now: () => clock.t };

	// A 0.26.124 snapshot: schema `discover-128b`, an item with no
	// `originalLanguage` and no canonical rating field.
	writeFileSync(file, JSON.stringify({
		version: 1,
		schema: 'discover-128b',
		fingerprint: '00000000000000000000000000000000',
		savedAt: clock.t,
		entries: { 'browse|page=1': { at: clock.t, payload: page(row(1)) } }
	}));

	const cache = createDiscoverCache({ file, now: clock.now, staleMs: 1000, maxStaleMs: 10000, schema: DISCOVER_CACHE_SCHEMA, sourceKey: 'A' });
	let calls = 0;
	const result = await cache.get('browse|page=1', async () => { calls++; return page(row(2, { originalLanguage: 'en' })); });
	assert.equal(result.cacheState, 'miss', 'the old-schema entry is not a fresh hit');
	assert.equal(calls, 1, 'the loader ran instead of replaying the stale entry');
	assert.equal(result.items[0].id, 2);
	assert.equal(result.items[0].originalLanguage, 'en');
	await cache.flush();
	assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, DISCOVER_CACHE_SCHEMA, 'the new snapshot is written under the bumped schema');
});

test('the production schema identifier has moved off discover-128b', () => {
	assert.notEqual(DISCOVER_CACHE_SCHEMA, 'discover-128b');
	assert.match(DISCOVER_CACHE_SCHEMA, /^discover-/);
});

test('a snapshot under the current schema is still reused', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'discover-schema-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'snapshot.json');
	const clock = { t: Date.UTC(2026, 0, 15), now: () => clock.t };

	const warm = createDiscoverCache({ file, now: clock.now, staleMs: 1000, maxStaleMs: 10000, schema: DISCOVER_CACHE_SCHEMA, sourceKey: 'A' });
	await warm.get('browse|page=1', async () => page(row(9, { originalLanguage: 'en' })));
	await warm.flush();

	const cold = createDiscoverCache({ file, now: clock.now, staleMs: 1000, maxStaleMs: 10000, schema: DISCOVER_CACHE_SCHEMA, sourceKey: 'A' });
	let calls = 0;
	const hit = await cold.get('browse|page=1', async () => { calls++; return page(row(10)); });
	assert.equal(hit.cacheState, 'fresh', 'a current-schema entry is a hit');
	assert.equal(calls, 0, 'a current-schema entry is not refetched');
	assert.equal(hit.items[0].id, 9);
});
