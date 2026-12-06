import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const source = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const item = (id, extra = {}) => ({ id, type: 'movie', title: 'Film ' + id, poster: '/poster.jpg', ...extra });
const response = sections => ({ ok: true, json: async () => ({ sections }) });
const plain = value => JSON.parse(JSON.stringify(value));

function harness(fetch) {
	const ids = [];
	const state = { authReady: true, generation: 0 };
	const events = [];
	let home = true;
	let now = 1000;
	const discovery = {
		hidden: true,
		children: [],
		contains: () => false,
		replaceChildren(...rows) { this.children = rows; },
	};
	const context = {
		AbortController, URLSearchParams, fetch, Date: { now: () => now },
		document: { activeElement: null },
		homeFeedState: state,
		serverFavouritesRequired: false,
		homeContextPayload: () => ({}),
		stopHomeArtworkContinuation: () => {},
		api: async () => ({}),
		writeHomeCache: () => {},
		hideBootOverlay: () => {},
		renderHomeFeed: () => events.push('home-painted'),
		feedAvailabilityPending: () => 0,
		startHomeArtworkContinuation: () => {},
		isHomeView: () => home,
		preserveScrollAnchor: fn => fn(),
		homeRowSection: row => row,
		location: { assign: href => events.push(href) },
		showDetails: id => events.push('details:' + id),
		$: selector => ({
			'#homeDiscovery': discovery,
			'#homeRows': { querySelectorAll: () => ids.map(id => ({ dataset: { tellyboxItem: id } })) },
			'#homeFeed': {},
			'#homeFeedStatus': {},
		}[selector]),
	};
	const functions = runInNewContext(
		source('async function loadHomeFeed(', '// The deferred Continue half of Home.')
			+ source('function openCardDetails(', 'function card(')
			+ '\n;({homeDiscoverItem, homeDiscoverRows, loadHomeDiscovery, loadHomeFeed, resetHomeDiscovery, renderHomeDiscovery, openCardDetails});',
		context,
	);
	return {
		...functions, ids, state, events, discovery,
		advance: milliseconds => { now += milliseconds; },
		leave: () => { home = false; functions.resetHomeDiscovery(); },
	};
}

test('Discover mapper keeps playback id priority and routes both card actions to Discover', () => {
	const h = harness();
	const card = h.homeDiscoverItem(item(42, { type: 'tv', watchId: 'local', vodId: 'remote', statusLabel: 'Available' }));
	assert.deepEqual(plain(card), {
		Id: 'local', Name: 'Film 42', Type: 'Series', Artwork: '/poster.jpg',
		_discover: { type: 'tv', id: 42 }, _status: 'Available',
	});
	assert.equal(h.homeDiscoverItem(item(1, { vodId: 'remote' })).Id, 'remote');
	assert.equal(h.homeDiscoverItem(item(1)).Id, 'discover:movie:1');
	h.openCardDetails(card);
	h.openCardDetails({ Id: 'local' });
	assert.deepEqual(h.events, ['/discover?type=tv&id=42&title=42', 'details:local']);
	assert.match(source('function card(', 'function homeTile('), /openCardDetails\(item\)/);
	assert.match(source('function homeTile(', 'function homeRowSection('), /openCardDetails\(item\)/);
});

test('ordered Discover rails dedupe both source IDs and cap items at twelve', () => {
	const h = harness();
	const common = item(99, { watchId: 'local-99', vodId: 'vod-99' });
	const rows = h.homeDiscoverRows([
		{ id: 'uk-services', items: [item(999), common] },
		{ id: 'netflix', items: [item(998), item(999)] },
		{ id: 'top', items: [item(4), item(997)] },
		{ id: 'all', items: [common, ...Array.from({ length: 20 }, (_, i) => item(i + 1))] },
	], ['vod-99']);
	assert.deepEqual(plain(rows.map(row => [row.title, row.items.length])), [
		['New this week', 12], ['Top rated this week', 1], ['New on Netflix', 2],
	]);
});

test('Home paints and settles before the single Discover request resolves, then reconciles late Home cards', async () => {
	let resolve;
	const pending = new Promise(done => { resolve = done; });
	const h = harness(url => { h.events.push(url); return pending; });
	await h.loadHomeFeed();
	assert.deepEqual(h.events, ['home-painted', '/api/discover/new-this-week']);
	assert.equal(h.discovery.hidden, true);
	assert.match(index, /id="homeRows"><\/div>\s*<div id="homeDiscovery" hidden/);
	resolve(response([{ id: 'all', items: [item(1, { watchId: 'a' }), item(2)] }]));
	await new Promise(done => setImmediate(done));
	assert.equal(h.discovery.hidden, false);
	assert.equal(h.discovery.children[0].items.length, 2);
	const initialRows = h.discovery.children;
	h.renderHomeDiscovery();
	assert.equal(h.discovery.children, initialRows);
	h.ids.push('a');
	h.renderHomeDiscovery();
	assert.equal(h.discovery.children[0].items.length, 1);
	assert.equal(h.discovery.children[0].items[0].Id, 'discover:movie:2');
});

test('empty and failed Discover requests leave the optional container hidden', async () => {
	for (const fetch of [async () => response([]), async () => ({ ok: false }), async () => { throw new Error('offline'); }]) {
		const h = harness(fetch);
		h.state.data = {};
		await h.loadHomeDiscovery();
		assert.equal(h.discovery.hidden, true);
		assert.equal(h.discovery.children.length, 0);
	}
});

test('navigation aborts the Discover request and a stale completion cannot render', async () => {
	let signal, resolve;
	const h = harness((url, options) => {
		signal = options.signal;
		return new Promise(done => { resolve = done; });
	});
	h.state.data = {};
	const pending = h.loadHomeDiscovery();
	h.leave();
	assert.equal(signal.aborted, true);
	resolve(response([{ id: 'all', items: [item(1)] }]));
	await pending;
	assert.equal(h.discovery.hidden, true);
	assert.equal(h.discovery.children.length, 0);
});

test('same-tab Home loads retry after a quiet cooldown and revalidate populated rails after ten minutes', async () => {
	let requests = 0;
	const charts = [];
	let resolveRetry;
	const h = harness(async url => {
		// Per-key charts are a separate, additive fetch; only the section feed
		// counts as a Home discovery refresh.
		if (String(url).startsWith('/api/discover/trending/')) {
			charts.push(url);
			return { ok: true, json: async () => ({ items: [] }) };
		}
		requests += 1;
		if (requests === 1) throw new Error('offline');
		if (requests === 2) return new Promise(resolve => { resolveRetry = resolve; });
		return response([{ id: 'all', items: [item(1)] }]);
	});
	await h.loadHomeFeed();
	await new Promise(done => setImmediate(done));
	assert.equal(h.discovery.hidden, true);
	h.advance(59_999);
	await h.loadHomeFeed();
	assert.equal(requests, 1);
	h.advance(1);
	const retry = h.loadHomeDiscovery();
	await h.loadHomeFeed();
	assert.equal(requests, 2);
	resolveRetry(response([{ id: 'all', items: [item(1)] }]));
	await retry;
	assert.deepEqual(charts, [
		'/api/discover/trending/netflix-tv',
		'/api/discover/trending/netflix-movie',
		'/api/discover/trending/uk-tv',
		'/api/discover/trending/docs-tv',
		'/api/discover/trending/week-movie',
	]);
	assert.equal(h.discovery.hidden, false);
	const originalRows = h.discovery.children;
	h.advance(599_999);
	await h.loadHomeDiscovery();
	assert.equal(requests, 2);
	h.advance(1);
	await h.loadHomeDiscovery();
	assert.equal(requests, 3);
	assert.equal(h.discovery.children, originalRows);
});
