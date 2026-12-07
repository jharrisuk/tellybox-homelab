/* Release 136 web performance: response compression.
 *
 * The server has no compression dependency; this exercises the node:zlib
 * middleware directly against a real HTTP server so the negotiation, headers
 * and byte-for-byte bodies are the ones a browser sees.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createCompression } from '../http-compression.mjs';

const jsBody = Array.from({ length: 300 }, (_, index) => `export const value${index} = ${index};`).join('\n') + '\n';
const smallBody = 'const tiny = 1;\n';
const pngBody = Buffer.alloc(4096, 0x89);
const jsonBody = { rows: Array.from({ length: 200 }, (_, index) => ({ id: index, name: 'Title ' + index })) };

function request(server, pathname, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: '127.0.0.1', port: server.address().port, path: pathname, method: 'GET',
			headers: { Connection: 'close', ...headers },
		}, res => {
			const chunks = [];
			res.on('data', chunk => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
		});
		req.on('error', reject);
		req.end();
	});
}

async function fixture(t) {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'web-perf-136-compression-'));
	writeFileSync(path.join(directory, 'asset.js'), jsBody);
	const app = express();
	app.use(createCompression());
	app.get('/big.js', (req, res) => res.type('application/javascript').send(jsBody));
	app.get('/big.css', (req, res) => res.type('text/css').send(jsBody));
	app.get('/big.html', (req, res) => res.type('text/html').send('<p>' + jsBody + '</p>'));
	app.get('/small.js', (req, res) => res.type('application/javascript').send(smallBody));
	app.get('/image.png', (req, res) => res.type('image/png').send(pngBody));
	app.get('/api/data', (req, res) => res.json(jsonBody));
	app.get('/already-encoded.js', (req, res) => {
		res.type('application/javascript');
		res.setHeader('Content-Encoding', 'identity');
		res.send(jsBody);
	});
	app.get('/no-transform.js', (req, res) => {
		res.set('Cache-Control', 'no-store, no-transform');
		res.type('application/javascript').send(jsBody);
	});
	app.get('/events', (req, res) => {
		res.type('text/event-stream');
		res.write('data: ' + 'x'.repeat(4000) + '\n\n');
		res.end();
	});
	app.get('/cors.json', (req, res) => {
		// The same Vary value the CORS handler sets for an allowed public origin.
		res.setHeader('Vary', 'Origin');
		res.type('application/json').send(jsonBody);
	});
	app.use(express.static(directory, { etag: true, lastModified: true }));
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
	return server;
}

test('gzip compresses a large JS response with Content-Encoding and Vary', async t => {
	const server = await fixture(t);
	const response = await request(server, '/big.js', { 'Accept-Encoding': 'gzip, deflate, br' });
	// Brotli is preferred when offered; the gzip-only case is asserted separately.
	assert.equal(response.headers['content-encoding'], 'br');
	assert.match(response.headers.vary || '', /Accept-Encoding/i);
	assert.deepEqual(zlib.brotliDecompressSync(response.body).toString('utf8'), jsBody);
	assert.ok(response.body.length < Buffer.byteLength(jsBody) / 2, 'compressed body is materially smaller');
});

test('gzip is used when the client does not accept brotli', async t => {
	const server = await fixture(t);
	const response = await request(server, '/big.js', { 'Accept-Encoding': 'gzip' });
	assert.equal(response.headers['content-encoding'], 'gzip');
	assert.match(response.headers.vary || '', /Accept-Encoding/i);
	assert.deepEqual(zlib.gunzipSync(response.body).toString('utf8'), jsBody);
});

test('JSON API responses are compressed and still parse', async t => {
	const server = await fixture(t);
	const response = await request(server, '/api/data', { 'Accept-Encoding': 'gzip' });
	assert.equal(response.headers['content-encoding'], 'gzip');
	assert.match(response.headers['content-type'], /application\/json/);
	assert.deepEqual(JSON.parse(zlib.gunzipSync(response.body).toString('utf8')), jsonBody);
});

test('bodies below the threshold are sent identity-encoded but still declare Vary', async t => {
	const server = await fixture(t);
	const response = await request(server, '/small.js', { 'Accept-Encoding': 'gzip, br' });
	assert.equal(response.headers['content-encoding'], undefined);
	assert.match(response.headers.vary || '', /Accept-Encoding/i);
	assert.equal(response.body.toString('utf8'), smallBody);
});

test('images are never compressed and do not grow', async t => {
	const server = await fixture(t);
	const response = await request(server, '/image.png', { 'Accept-Encoding': 'gzip, br' });
	assert.equal(response.headers['content-encoding'], undefined);
	assert.deepEqual(response.body, pngBody);
});

test('a client that only accepts identity gets the raw body', async t => {
	const server = await fixture(t);
	const response = await request(server, '/big.js', { 'Accept-Encoding': 'identity' });
	assert.equal(response.headers['content-encoding'], undefined);
	assert.equal(response.body.toString('utf8'), jsBody);
});

test('text/html and text/css are recognised as compressible', async t => {
	const server = await fixture(t);
	for (const pathname of ['/big.css', '/big.html']) {
		const response = await request(server, pathname, { 'Accept-Encoding': 'gzip' });
		assert.equal(response.headers['content-encoding'], 'gzip', pathname);
		assert.ok(response.body.length < Buffer.byteLength(jsBody) / 2, pathname + ' is smaller');
	}
});

test('a static file streamed by express.static is compressed (writeHead path)', async t => {
	const server = await fixture(t);
	const response = await request(server, '/asset.js', { 'Accept-Encoding': 'gzip' });
	assert.equal(response.headers['content-encoding'], 'gzip');
	assert.match(response.headers.vary || '', /Accept-Encoding/i);
	assert.deepEqual(zlib.gunzipSync(response.body).toString('utf8'), jsBody);
	assert.ok(response.body.length < Buffer.byteLength(jsBody) / 2);
});

test('a Range request still returns the exact bytes and no Content-Encoding', async t => {
	const server = await fixture(t);
	const response = await request(server, '/asset.js', { 'Accept-Encoding': 'gzip, br', Range: 'bytes=0-99' });
	assert.equal(response.status, 206);
	assert.match(response.headers['content-range'], /^bytes 0-99\//);
	assert.equal(response.headers['content-encoding'], undefined);
	assert.equal(response.body.length, 100);
	assert.equal(response.body.toString('utf8'), jsBody.slice(0, 100));
});

test('an already-encoded body and a no-transform response are passed through', async t => {
	const server = await fixture(t);
	const encoded = await request(server, '/already-encoded.js', { 'Accept-Encoding': 'gzip' });
	assert.equal(encoded.headers['content-encoding'], 'identity');
	assert.equal(encoded.body.toString('utf8'), jsBody);

	const noTransform = await request(server, '/no-transform.js', { 'Accept-Encoding': 'gzip' });
	assert.equal(noTransform.headers['content-encoding'], undefined);
	assert.equal(noTransform.body.toString('utf8'), jsBody);
});

test('text/event-stream is never compressed', async t => {
	const server = await fixture(t);
	const response = await request(server, '/events', { 'Accept-Encoding': 'gzip, br' });
	assert.equal(response.status, 200);
	assert.equal(response.headers['content-encoding'], undefined, 'SSE must stay byte-for-byte and unbuffered');
	assert.match(response.headers['content-type'], /^text\/event-stream/);
	assert.match(response.body.toString('utf8'), /^data: x{4000}\n\n$/);
});

test('a CORS Vary: Origin is merged with Vary: Accept-Encoding on a compressed response', async t => {
	const server = await fixture(t);
	const response = await request(server, '/cors.json', { 'Accept-Encoding': 'gzip' });
	assert.equal(response.headers['content-encoding'], 'gzip');
	const vary = String(response.headers.vary || '').split(',').map(part => part.trim().toLowerCase());
	assert.ok(vary.includes('origin'), 'the existing Origin variant is kept: ' + vary.join(','));
	assert.ok(vary.includes('accept-encoding'), 'the encoding variant is added: ' + vary.join(','));
	assert.deepEqual(JSON.parse(zlib.gunzipSync(response.body).toString('utf8')), jsonBody);
});
