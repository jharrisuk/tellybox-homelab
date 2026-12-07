/* Release 136 web performance: static/HTML cache policy.
 *
 * Pins the rules the release depends on:
 *  - only a URL that carries a version may be cached for a year;
 *  - unversioned files and every HTML shell revalidate;
 *  - a static response that sits behind the viewer gate is `private`, never
 *    `public`, even though the bytes are the same for every viewer;
 *  - genuinely pre-gate assets (login stylesheet, logos) may stay `public`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
	IMMUTABLE, REVALIDATE, STATIC_REVALIDATE, PRIVATE_IMMUTABLE, PRIVATE_STATIC_REVALIDATE,
	staticCacheControl, pageCacheControl, hasVersionQuery, isVersionedStatic,
	staticCachePolicy, pageCachePolicy,
} from '../cache-policy.mjs';

test('versioned assets are immutable; unversioned ones only revalidate', () => {
	// Default (post-gate) is private.
	assert.equal(staticCacheControl('/app.js', '?v=20261206'), PRIVATE_IMMUTABLE);
	assert.equal(staticCacheControl('/style.css', '?v=20261206'), PRIVATE_IMMUTABLE);
	assert.equal(staticCacheControl('/app.js'), PRIVATE_STATIC_REVALIDATE);
	assert.equal(staticCacheControl('/style.css'), PRIVATE_STATIC_REVALIDATE);
	assert.equal(staticCacheControl('/tellybox-wordmark.png'), PRIVATE_STATIC_REVALIDATE);
	assert.equal(staticCacheControl('/home-124.css'), PRIVATE_IMMUTABLE, 'the version segment is part of the name');
	assert.equal(staticCacheControl('/player-12.js'), PRIVATE_IMMUTABLE);
	// Pre-gate / CDN call sites opt in explicitly.
	assert.equal(staticCacheControl('/style.css', '?v=20261206', { publiclyCacheable: true }), IMMUTABLE);
	assert.equal(staticCacheControl('/tellybox-logo.png', '', { publiclyCacheable: true }), STATIC_REVALIDATE);
});

test('non-static paths are left alone and a version must be a real token', () => {
	assert.equal(staticCacheControl('/api/search', '?q=star'), null);
	assert.equal(staticCacheControl('/images/abc/Primary', '?width=400'), null);
	assert.equal(staticCacheControl('/stream/abc'), null);
	assert.equal(hasVersionQuery('/app.js', '?v=../etc/passwd'), false);
	assert.equal(hasVersionQuery('/app.js', '?v='), false);
	assert.equal(hasVersionQuery('/app.js', '?v=a&v=b'), false);
	assert.equal(hasVersionQuery('/app.js', '?v=abc_DEF-123.4'), true);
	assert.equal(isVersionedStatic('/app.js', '?v=' + 'x'.repeat(65)), false, 'bounded token');
});

test('HTML entry points are no-cache and APIs are not touched', () => {
	for (const page of ['/', '/settings', '/settings.html', '/activity', '/discover', '/search', '/coming-soon', '/login', '/apps']) {
		assert.equal(pageCacheControl(page), REVALIDATE, page);
	}
	assert.equal(pageCacheControl('/api/status'), null);
	assert.equal(pageCacheControl('/api/web/home'), null);
	assert.equal(pageCacheControl('/stream/abc'), null);
});

async function serve(t, { publiclyCacheable = false } = {}) {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'web-perf-136-cache-'));
	for (const name of ['app.js', 'home-124.css', 'autoplay.js', 'style.css', 'tellybox-logo.png']) {
		writeFileSync(path.join(directory, name), '/* ' + name + ' */\n');
	}
	writeFileSync(path.join(directory, 'page.html'), '<!doctype html><title>x</title>');
	const app = express();
	app.use(pageCachePolicy());
	app.use(staticCachePolicy({ publiclyCacheable }));
	app.use(express.static(directory, { etag: true, lastModified: true }));
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
	const get = (pathname, headers = {}) => new Promise((resolve, reject) => {
		const req = http.request({ host: '127.0.0.1', port: server.address().port, path: pathname, headers: { Connection: 'close', ...headers } }, res => {
			const chunks = [];
			res.on('data', chunk => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
		});
		req.on('error', reject);
		req.end();
	});
	return { get };
}

test('every post-gate static response is private, never public', async t => {
	const { get } = await serve(t);
	for (const [pathname, expected] of [
		['/app.js?v=20261206', PRIVATE_IMMUTABLE],
		['/app.js', PRIVATE_STATIC_REVALIDATE],
		['/home-124.css', PRIVATE_IMMUTABLE],
		['/autoplay.js', PRIVATE_STATIC_REVALIDATE],
		['/style.css', PRIVATE_STATIC_REVALIDATE],
		['/tellybox-logo.png', PRIVATE_STATIC_REVALIDATE],
	]) {
		const response = await get(pathname);
		assert.equal(response.status, 200, pathname);
		assert.equal(response.headers['cache-control'], expected, pathname + ' policy');
		assert.match(response.headers['cache-control'], /\bprivate\b/, pathname + ' is browser-only');
		assert.doesNotMatch(response.headers['cache-control'], /\bpublic\b/, pathname + ' must not be shared-cacheable');
	}
});

test('pre-gate assets may still be public', async t => {
	const { get } = await serve(t, { publiclyCacheable: true });
	const versioned = await get('/style.css?v=20261206');
	assert.equal(versioned.status, 200);
	assert.equal(versioned.headers['cache-control'], IMMUTABLE);
	assert.doesNotMatch(versioned.headers['cache-control'], /\bprivate\b/);

	const plain = await get('/tellybox-logo.png');
	assert.equal(plain.status, 200);
	assert.equal(plain.headers['cache-control'], STATIC_REVALIDATE);
	assert.doesNotMatch(plain.headers['cache-control'], /\bprivate\b/);
});

test('the middleware preserves ETag revalidation and HTML stays no-cache', async t => {
	const { get } = await serve(t);
	const plain = await get('/app.js');
	assert.ok(plain.headers.etag, 'an ETag is present for revalidation');
	const conditional = await get('/app.js', { 'If-None-Match': plain.headers.etag });
	assert.equal(conditional.status, 304, 'the ETag still produces a 304');
	assert.equal(conditional.body, '');

	const page = await get('/page.html');
	assert.equal(page.headers['cache-control'], REVALIDATE);
});
