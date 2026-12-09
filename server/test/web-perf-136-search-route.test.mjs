/* Release 136 security regression: the search memo is viewer-independent.
 *
 * The route is mounted with the real handler module. Two requests carry
 * different session ids, roles, capabilities and authorization headers; the
 * handler never reads any of them and passes only the query to the search
 * function. Both viewers must receive the same public catalogue result, the
 * second must be a memo hit, and a viewer-scoped result must never be stored
 * over the public one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createSearchCache } from '../search-cache.mjs';
import { createSearchHandler, SEARCH_CACHE_CONTROL } from '../search-route.mjs';

function request(server, pathname, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: '127.0.0.1', port: server.address().port, path: pathname, method: 'GET',
			headers: { Connection: 'close', ...headers },
		}, res => {
			const chunks = [];
			res.on('data', chunk => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
		});
		req.on('error', reject);
		req.end();
	});
}

test('two viewers with different sessions and capabilities cannot influence each other', async t => {
	const cache = createSearchCache({ ttlMs: 60_000 });
	const calls = [];
	const publicResult = { items: [{ Id: 'local-1', Name: 'Star Wars', Type: 'Movie' }], total: 1, page: 1 };
	const search = async query => { calls.push(query); return publicResult; };

	const app = express();
	// The request carries an identity, as it would behind the real auth gate.
	app.use((req, res, next) => {
		req.jserverViewer = {
			personId: req.get('x-test-session') || '',
			admin: req.get('x-test-role') === 'admin',
			capabilities: String(req.get('x-test-caps') || '').split(',').filter(Boolean),
		};
		next();
	});
	app.get('/api/search', createSearchHandler({ search, cache }));
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });

	const admin = await request(server, '/api/search?q=star', {
		'x-test-session': 'session-admin', 'x-test-role': 'admin',
		'x-test-caps': 'live,vod,recordings', Authorization: 'Bearer admin-token',
	});
	const guest = await request(server, '/api/search?q=star', {
		'x-test-session': 'session-guest', 'x-test-role': 'viewer',
		'x-test-caps': 'live', Authorization: 'Bearer guest-token',
	});

	assert.equal(admin.status, 200);
	assert.equal(guest.status, 200);
	assert.deepEqual(JSON.parse(admin.body), publicResult);
	assert.deepEqual(JSON.parse(guest.body), publicResult, 'the guest receives the same public catalogue result');
	assert.equal(admin.body, guest.body, 'byte-identical, so no session state leaked into the body');

	assert.equal(admin.headers['x-tellybox-search-cache'], 'miss');
	assert.equal(guest.headers['x-tellybox-search-cache'], 'hit', 'the second viewer reuses the public memo');
	assert.equal(admin.headers['cache-control'], SEARCH_CACHE_CONTROL);
	assert.equal(guest.headers['cache-control'], SEARCH_CACHE_CONTROL);
	assert.match(SEARCH_CACHE_CONTROL, /^private, max-age=60$/);
	assert.doesNotMatch(SEARCH_CACHE_CONTROL, /\bpublic\b/, 'the gated endpoint is never shared-cacheable');

	// The search function saw the query and nothing else: no request, viewer,
	// account, capability or authorization decision.
	assert.equal(calls.length, 1);
	assert.deepEqual(Object.keys(calls[0]), ['q']);
	assert.equal(calls[0].q, 'star');
	assert.equal(cache.size, 1, 'one public entry, not one per viewer');

	// A viewer-scoped result fails closed and cannot replace the public entry.
	assert.equal(cache.set({ q: 'star' }, { items: [{ Id: 'admin-private' }] }, { shared: false }), false);
	assert.deepEqual(cache.get({ q: 'star' }), publicResult);

	const guestAgain = await request(server, '/api/search?q=star', {
		'x-test-session': 'session-guest', 'x-test-role': 'viewer', 'x-test-caps': 'live',
	});
	assert.deepEqual(JSON.parse(guestAgain.body), publicResult);
	assert.doesNotMatch(guestAgain.body, /admin-private/);
});

test('a query that the search would reject is never stored', async t => {
	const cache = createSearchCache({ ttlMs: 60_000 });
	const search = async query => {
		if (query.q === 'boom') throw Object.assign(new Error('bad query'), { status: 400 });
		return { items: [], total: 0 };
	};
	const app = express();
	app.get('/api/search', createSearchHandler({ search, cache }));
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });

	const failed = await request(server, '/api/search?q=boom');
	assert.equal(failed.status, 400);
	assert.equal(cache.size, 0, 'a failed search is not memoised');
	assert.equal(failed.headers['cache-control'], undefined, 'the error path does not add a cache directive');
});
