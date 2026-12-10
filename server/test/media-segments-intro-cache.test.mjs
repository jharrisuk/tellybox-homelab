import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMediaSegments } from '../media-segments.mjs';

const NOW = 1766000000000, MINUTE = 60000, DAY = 86400000;
const EPISODE = {
	Id: 'ep-1', Type: 'Episode', RunTimeTicks: 1800 * 1e7, SeriesId: 'ser-1',
	ParentIndexNumber: 2, IndexNumber: 5, ProviderIds: { Imdb: 'tt0108778' }
};
const SERIES = { Id: 'ser-1', Type: 'Series', ProviderIds: { Imdb: 'tt0108778' } };

function harness(t, { media = {}, series = SERIES, items: extra = {}, jelly, fetcher, seed } = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-intro-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	let now = NOW;
	const calls = { jelly: 0, fetch: 0 };
	const items = { 'ep-1': { ...EPISODE, ...media }, 'ser-1': series, ...extra };
	if (seed) writeFileSync(path.join(directory, 'media-segments.json'), JSON.stringify(seed));
	const service = createMediaSegments({
		directory,
		item: async id => { if (!items[id]) throw Error('missing ' + id); return items[id]; },
		jelly: async url => { calls.jelly++; return jelly ? jelly(url) : { Items: [] }; },
		fetcher: async (url, options) => { calls.fetch++; return fetcher(url, options); },
		clock: () => now
	});
	const cache = () => JSON.parse(readFileSync(path.join(directory, 'media-segments.json'), 'utf8'));
	const entry = id => Object.entries(cache()).find(([key]) => key.startsWith(id + ':'))[1];
	return { directory, service, calls, cache, entry, now: () => now, advance: ms => { now += ms; } };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answer = (body = {}) => json({ imdb_id: 'tt0108778', season: 2, episode: 5, intro: null, recap: null, outro: null, ...body });

test('a confirmed 200 with no intro caches the empty answer for 24 hours', async t => {
	const h = harness(t, { fetcher: async () => answer({ no_intro: true }) });
	assert.deepEqual(await h.service.get('ep-1'), { segments: [], source: 'none' });
	assert.equal(h.entry('ep-1').until - h.now(), DAY);
	assert.equal(h.entry('ep-1').definitive, true);
	assert.equal(h.calls.fetch, 1);
});

test('a 200 without an explicit no_intro never earns the 24 hour empty TTL', async t => {
	const cases = [
		['no_intro:false', answer({ no_intro: false })],
		['no no_intro field', json({ imdb_id: 'tt0108778', season: 2, episode: 5, intro: null })]
	];
	for (const [label, response] of cases) {
		const h = harness(t, { fetcher: async () => response });
		assert.deepEqual(await h.service.get('ep-1'), { segments: [], source: 'none' }, label);
		assert.equal(h.entry('ep-1').until - h.now(), 5 * MINUTE, label);
		assert.equal(h.entry('ep-1').definitive, undefined, label);
	}
});

test('a confirmed intro answer keeps the week-long TTL and the documented query', async t => {
	let seen;
	const h = harness(t, { fetcher: async url => { seen = url; return answer({ intro: { start_sec: 42, end_sec: 132, confidence: .95, submission_count: 4 }, no_intro: false }); } });
	const value = await h.service.get('ep-1');
	assert.equal(value.source, 'IntroDB');
	assert.deepEqual(value.segments, [{ type: 'Intro', start: 42, end: 132, exact: false }]);
	assert.equal(h.entry('ep-1').until - h.now(), 7 * DAY);
	assert.equal(seen.origin, 'https://api.introdb.app');
	assert.equal(seen.pathname, '/segments');
	assert.equal(seen.searchParams.get('imdb_id'), 'tt0108778');
	assert.equal(seen.searchParams.get('season'), '2');
	assert.equal(seen.searchParams.get('episode'), '5');
});

test('single-submission community intros are accepted and still cached for a week', async t => {
	const h = harness(t, { fetcher: async () => answer({ intro: { start_sec: 128, end_sec: 160, confidence: 1, submission_count: 1 }, no_intro: false }) });
	assert.deepEqual(await h.service.get('ep-1'), { segments: [{ type: 'Intro', start: 128, end: 160, exact: false }], source: 'IntroDB' });
	assert.equal(h.entry('ep-1').until - h.now(), 7 * DAY);
});

test('low confidence is still rejected and the submission floor stays configurable', async t => {
	const low = harness(t, { fetcher: async () => answer({ intro: { start_sec: 128, end_sec: 160, confidence: .7, submission_count: 5 }, no_intro: false }) });
	assert.deepEqual(await low.service.get('ep-1'), { segments: [], source: 'none' }, 'a marker below .8 confidence is not offered');
	assert.equal(low.entry('ep-1').until - low.now(), 5 * MINUTE, 'a rejected marker is a coverage gap, not a confirmed absence');
	process.env.INTRODB_MIN_SUBMISSIONS = '2';
	t.after(() => { delete process.env.INTRODB_MIN_SUBMISSIONS; });
	const strict = harness(t, { fetcher: async () => answer({ intro: { start_sec: 128, end_sec: 160, confidence: 1, submission_count: 1 }, no_intro: false }) });
	assert.deepEqual(await strict.service.get('ep-1'), { segments: [], source: 'none' }, 'the default can be raised back to corroborated markers only');
	assert.equal(strict.entry('ep-1').until - strict.now(), 5 * MINUTE);
});

test('a 429 only caches for five minutes and cools down every other lookup', async t => {
	const h = harness(t, {
		items: { 'ep-2': { ...EPISODE, Id: 'ep-2', IndexNumber: 6 } },
		fetcher: async () => json({ detail: 'Too Many Requests' }, 429)
	});
	await h.service.get('ep-1');
	assert.equal(h.entry('ep-1').until - h.now(), 5 * MINUTE);
	assert.equal(h.calls.fetch, 1);
	await h.service.get('ep-1');
	assert.equal(h.calls.fetch, 1, 'the short-lived cache entry is reused instead of re-asking');
	await h.service.get('ep-2');
	assert.equal(h.calls.fetch, 1, 'the cooldown skips IntroDB for other episodes too');
	assert.equal(h.entry('ep-2').until - h.now(), 5 * MINUTE);
	h.advance(5 * MINUTE + 1);
	await h.service.get('ep-2');
	assert.equal(h.calls.fetch, 2, 'the lookup resumes once the cooldown expires');
});

test('a Jellyfin failure is transient instead of a day-long empty answer', async t => {
	const h = harness(t, { jelly: async () => { throw Error('Jellyfin offline'); }, fetcher: async () => answer({ no_intro: true }) });
	assert.deepEqual(await h.service.get('ep-1'), { segments: [], source: 'none' });
	assert.equal(h.calls.jelly, 1);
	assert.equal(h.entry('ep-1').until - h.now(), 5 * MINUTE);
});

test('missing or unusable identifiers skip IntroDB and only cache briefly', async t => {
	const cases = [
		['no series id', { media: { SeriesId: undefined } }],
		['unusable series imdb', { series: { Id: 'ser-1', Type: 'Series', ProviderIds: { Imdb: 'not-an-imdb' } } }],
		['non-integer season', { media: { ParentIndexNumber: 2.5 } }],
		['non-integer episode', { media: { IndexNumber: '5' } }]
	];
	for (const [label, options] of cases) {
		const h = harness(t, { ...options, fetcher: async () => { throw Error('IntroDB must not be called: ' + label); } });
		await h.service.get('ep-1');
		assert.equal(h.calls.fetch, 0, label);
		assert.equal(h.entry('ep-1').until - h.now(), 5 * MINUTE, label);
	}
});

test('a 404, a mismatched body and a filtered intro all stay transient', async t => {
	const scenarios = [
		['not found', async () => json({ detail: 'Not Found' }, 404), 'no definitive answer'],
		['mismatched body', async () => json({ imdb_id: 'tt9999999', season: 2, episode: 5, intro: null, no_intro: true }), 'the answer is for another episode'],
		['unusable intro', async () => answer({ intro: { start_sec: 42, end_sec: 132, confidence: .5, submission_count: 1 }, no_intro: false }), 'an intro exists but did not survive the filters']
	];
	for (const [label, fetcher, reason] of scenarios) {
		const h = harness(t, { fetcher });
		assert.deepEqual(await h.service.get('ep-1'), { segments: [], source: 'none' }, label);
		assert.equal(h.entry('ep-1').until - h.now(), 5 * MINUTE, label + ': ' + reason);
	}
});

test('a disabled IntroDB lookup is transient and never calls the network', async t => {
	process.env.INTRODB_ENABLED = '0';
	t.after(() => { delete process.env.INTRODB_ENABLED; });
	const h = harness(t, { fetcher: async () => { throw Error('IntroDB must stay disabled'); } });
	await h.service.get('ep-1');
	assert.equal(h.calls.fetch, 0);
	assert.equal(h.entry('ep-1').until - h.now(), 5 * MINUTE);
});

test('Jellyfin intro segments win, are cached for a week and skip IntroDB', async t => {
	const h = harness(t, {
		jelly: async () => ({ Items: [{ Type: 'Intro', StartTicks: 10 * 1e7, EndTicks: 70 * 1e7 }] }),
		fetcher: async () => { throw Error('IntroDB must not be needed'); }
	});
	assert.deepEqual(await h.service.get('ep-1'), { segments: [{ type: 'Intro', start: 10, end: 70, exact: true }], source: 'Jellyfin' });
	assert.equal(h.calls.fetch, 0);
	assert.equal(h.entry('ep-1').until - h.now(), 7 * DAY);
});

test('existing media-segments.json entries keep their shape and are reused', async t => {
	const key = ['ep-1', 1800, 'tt0108778', 2, 5].join(':'), value = { segments: [{ type: 'Intro', start: 10, end: 40, exact: true }], source: 'Jellyfin' };
	const h = harness(t, { seed: { [key]: { until: NOW + DAY, value } } });
	assert.deepEqual(await h.service.get('ep-1'), value);
	assert.equal(h.calls.jelly, 0);
	assert.equal(h.calls.fetch, 0);
});

test('legacy empty entries are pruned on load while genuine answers survive', async t => {
	const legacy = { until: NOW + DAY, value: { segments: [], source: 'none' } };
	const keep = { until: NOW + 7 * DAY, value: { segments: [{ type: 'Intro', start: 10, end: 40, exact: false }], source: 'IntroDB' } };
	const definitive = { until: NOW + DAY, value: { segments: [], source: 'none' }, definitive: true };
	const h = harness(t, {
		items: {
			'ep-legacy': { ...EPISODE, Id: 'ep-legacy' },
			'ep-keep': { ...EPISODE, Id: 'ep-keep' },
			'ep-definitive': { ...EPISODE, Id: 'ep-definitive' }
		},
		seed: { 'ep-legacy:1800:tt0108778:2:5': legacy, 'ep-keep:1800:tt0108778:2:5': keep, 'ep-definitive:1800:tt0108778:2:5': definitive },
		fetcher: async () => answer({ no_intro: true })
	});
	assert.deepEqual(Object.keys(h.cache()).filter(key => key.startsWith('ep-legacy:')), [], 'an empty entry written before the marker existed is dropped');
	assert.deepEqual(h.cache()['ep-keep:1800:tt0108778:2:5'], keep, 'a genuine hit is retained');
	assert.deepEqual(h.cache()['ep-definitive:1800:tt0108778:2:5'], definitive, 'a confirmed no-intro answer is retained');
	assert.deepEqual(await h.service.get('ep-keep'), keep.value);
	assert.deepEqual(await h.service.get('ep-definitive'), definitive.value);
	assert.equal(h.calls.fetch, 0);
	assert.equal(h.calls.jelly, 0);
	await h.service.get('ep-legacy');
	assert.equal(h.calls.fetch, 1, 'the pruned episode is looked up again');
	assert.equal(h.entry('ep-legacy').definitive, true, 'the fresh confirmed answer carries the marker');
});
