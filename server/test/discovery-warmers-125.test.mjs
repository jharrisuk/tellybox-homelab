import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryFeeds, filterFields } from '../discovery-feeds.mjs';
import { mediaView } from '../seerr.mjs';

// A boot-time crash here takes the whole server down: server.mjs calls
// `void seerr.startDiscoverCache()` while the module loads, and the warm set is
// built by discoverWarmers(). A missing filters argument must not throw.
test('filterFields treats an omitted argument as no filters', () => {
	assert.deepEqual(filterFields(), {});
	assert.deepEqual(filterFields(undefined), {});
	assert.deepEqual(filterFields({}), {});
	assert.deepEqual(filterFields({ minRating: 6.5 }), { minRating: 6.5 });
});

test('the discovery warm set builds keys without throwing', () => {
	const feed = createDiscoveryFeeds({
		call: async () => ({ results: [] }),
		view: mediaView,
		enrich: async items => items
	});
	const warmers = feed.discoverWarmers();
	assert.ok(Array.isArray(warmers));
	assert.ok(warmers.length >= 5, 'at least the provider rails are warmed');
	for (const warmer of warmers) {
		assert.equal(typeof warmer.key, 'string');
		assert.ok(warmer.key.length > 0);
		assert.equal(typeof warmer.load, 'function');
	}
});

test('a warm loader runs with no filters', async () => {
	const asked = [];
	const feed = createDiscoveryFeeds({
		call: async route => { asked.push(route); return { results: [] }; },
		view: mediaView,
		enrich: async items => items
	});
	const warmer = feed.discoverWarmers()[0];
	await warmer.load();
	assert.ok(asked.length > 0, 'the loader actually asked upstream');
	assert.ok(asked.every(route => !/undefined|null/.test(String(route))), 'no undefined leaked into a query');
});
