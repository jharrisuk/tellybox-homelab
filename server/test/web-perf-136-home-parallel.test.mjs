/* Release 136 web performance: Home catalogue read.
 *
 * `vodLibrary.all()` used to await the local Jellyfin read and the metadata
 * cache lookup one after the other. They are independent, and Home's cold
 * request is dominated by the catalogue/index restore rather than by this
 * hop. This pins that the two calls now overlap without changing the merged
 * result the Home route receives.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVodLibrary } from '../vod-library.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the local read and the metadata lookup overlap and still merge identically', async t => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'web-perf-136-home-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const catalogueFile = path.join(directory, 'vod-catalogue.json');
	writeFileSync(catalogueFile, JSON.stringify({
		time: Date.now(),
		items: [{ Id: 'dispatch-movie-1', Name: 'Remote film', Type: 'Movie', Source: 'streamed', ProviderIds: { Tmdb: '11' } }],
	}));
	const events = [];
	const library = createVodLibrary({
		dispatcharr: { status: () => ({ connected: true }), api: async () => ({ results: [], next: null }) },
		localItems: async () => {
			events.push('local-start');
			await delay(30);
			events.push('local-end');
			return [{ Id: 'local-movie-1', Name: 'Local film', Type: 'Movie', Source: 'local' }];
		},
		localItem: async () => null,
		localEpisodes: async () => ({ items: [] }),
		file: catalogueFile,
		linksFile: null,
		seriesLinks: {},
		metadata: {
			cached: async items => {
				events.push('metadata-start');
				await delay(30);
				events.push('metadata-end');
				return items;
			},
		},
	});
	const items = await library.all();
	assert.deepEqual(items.map(item => item.Id).sort(), ['dispatch-movie-1', 'local-movie-1']);
	// Both reads must have started before either finished. Before release 136
	// the sequence was local-start, local-end, metadata-start, metadata-end.
	const firstEnd = Math.min(events.indexOf('local-end'), events.indexOf('metadata-end'));
	assert.ok(events.indexOf('local-start') < firstEnd);
	assert.ok(events.indexOf('metadata-start') < firstEnd, 'metadata work starts while the local read is in flight: ' + events.join(','));
});
