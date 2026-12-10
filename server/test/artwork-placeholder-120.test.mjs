import test from 'node:test';
import assert from 'node:assert/strict';
import { placeholderArtwork, createArtworkOrigin } from '../artwork-origin.mjs';

function fakeRes() {
	return {
		headersSent: false, writableEnded: false, headers: {}, statusCode: 200, body: undefined,
		setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
		status(code) { this.statusCode = code; return this; },
		json(body) { this.body = body; this.writableEnded = true; return this; },
		send(body) { this.body = body; this.writableEnded = true; return this; },
		end() { this.writableEnded = true; },
	};
}

function origin(overrides = {}) {
	return createArtworkOrigin({
		cdn: { enabled: true, verify: () => ({ p: 'dispatcharr-channel', i: 'abc', e: Date.now() + 60_000 }) },
		dispatcharr: { origin: 'https://dispatch.example', channels: async () => [
			{ id: 'abc', name: 'MUSIC 001: Canada\'s Finest', group: '24/7 Concerts', logo: '' },
		] },
		now: () => Date.now(),
		...overrides,
	});
}

const TILE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);

test('a channel with no artwork gets a deterministic tile instead of a 404', async () => {
	const res = fakeRes();
	await origin({ tilePng: async () => TILE })({ method: 'GET', params: { token: 't', name: 'image.jpg' } }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.headers['content-type'], 'image/png', 'PNG wins so BitmapFactory clients render the card');
	assert.deepEqual(res.body, TILE);
	assert.match(String(res.headers['cache-control']), /must-revalidate/);
});

test('the signed origin falls back to the SVG tile when the PNG renderer cannot deliver', async () => {
	const res = fakeRes();
	await origin({ tilePng: async () => null })({ method: 'GET', params: { token: 't', name: 'image.jpg' } }, res);
	assert.equal(res.statusCode, 200);
	assert.match(String(res.headers['content-type']), /^image\/svg\+xml/);
	assert.match(String(res.body), /^<\?xml/);
	assert.match(String(res.body), /Canada&apos;s Finest|Canada/);
	assert.match(String(res.headers['cache-control']), /must-revalidate/);
});

test('HEAD returns the type without a body', async () => {
	const res = fakeRes();
	await origin({ tilePng: async () => TILE })({ method: 'HEAD', params: { token: 't', name: 'image.jpg' } }, res);
	assert.equal(res.headers['content-type'], 'image/png');
	assert.equal(res.body, undefined);
	const svgRes = fakeRes();
	await origin({ tilePng: async () => null })({ method: 'HEAD', params: { token: 't', name: 'image.jpg' } }, svgRes);
	assert.match(String(svgRes.headers['content-type']), /image\/svg\+xml/);
	assert.equal(svgRes.body, undefined);
});

test('the tile is stable for the same title and differs for another', () => {
	const a = placeholderArtwork('3 Ninjas');
	const b = placeholderArtwork('3 Ninjas');
	const c = placeholderArtwork('Ace Ventura');
	assert.equal(a, b);
	assert.notEqual(a, c);
	assert.match(a, /hsl\(\d+ 30% 17%\)/);
});

test('titles are escaped and wrapped to three lines with an ellipsis', () => {
	const escaped = placeholderArtwork('Tom & Jerry <Live>');
	assert.match(escaped, /Tom &amp; Jerry/);
	assert.doesNotMatch(escaped, /<Live>/);
	const long = placeholderArtwork('One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve');
	const tspans = (long.match(/<tspan /g) || []).length;
	assert.equal(tspans, 3);
	assert.match(long, /\u2026/);
});

test('a channel that does have artwork still proxies it', async () => {
	let proxied = 0;
	const res = fakeRes();
	await origin({
		dispatcharr: { origin: 'https://dispatch.example', channels: async () => [
			{ id: 'abc', name: 'With Logo', group: '24/7 Movies', logo: '/api/channels/logos/42/cache/' },
		] },
		proxyImage: async () => { proxied++; },
	})({ method: 'GET', params: { token: 't', name: 'image.jpg' } }, res);
	assert.equal(proxied, 1);
	assert.notEqual(res.headers['content-type'], 'image/svg+xml; charset=utf-8');
});
