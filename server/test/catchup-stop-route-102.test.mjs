import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

// End-to-end: an authenticated owner stop on a direct (non-relay) catch-up
// session returns 204, removes the session (later media reads get 410), and a
// second stop stays 204. The fix wires the catchupPlayer onStopped callback to
// the direct-session cleanup, so this path matches the live/direct path.

const uuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const epgId = 'epg.test.channel';

test('direct catch-up stop returns 204, ends the session and is idempotent', { timeout: 30000 }, async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'catchup-stop-route-'));
	const servers = [];
	t.after(() => {
		rmSync(directory, { recursive: true, force: true });
		for (const server of servers) { server.closeAllConnections?.(); server.close(); }
	});
	const listen = handler => new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => { servers.push(server); resolve(server); }); });

	const now = Math.floor(Date.now() / 1000) * 1000;
	const start = new Date(now - 2 * 3600000).toISOString();
	const end = new Date(now - 1 * 3600000).toISOString();
	const xmltv = iso => new Date(iso).toISOString().replace(/[-:T]/g, '').replace(/\.\d+Z$/, ' +0000');

	const dispatcharr = await listen((req, res) => {
		const u = new URL(req.url, 'http://x');
		if (u.pathname === '/output/m3u') {
			res.setHeader('content-type', 'audio/mpegurl');
			return res.end(`#EXTM3U\n#EXTINF:-1 tvg-id="${epgId}" tvg-chno="1" group-title="UK",Test Channel\nhttp://127.0.0.1:${dispatcharr.address().port}/proxy/ts/stream/${uuid}\n`);
		}
		if (u.pathname === '/output/epg') {
			res.setHeader('content-type', 'application/xml');
			return res.end(`<?xml version="1.0" encoding="UTF-8"?><tv><channel id="${epgId}"><display-name>Test</display-name></channel><programme start="${xmltv(start)}" stop="${xmltv(end)}" channel="${epgId}"><title>Test Programme</title></programme></tv>`);
		}
		if (u.pathname === '/api/channels/channels/') {
			res.setHeader('content-type', 'application/json');
			return res.end(JSON.stringify([{ uuid, is_catchup: true, catchup_days: 7 }]));
		}
		if (u.pathname === '/api/catchup/sessions/') {
			res.setHeader('content-type', 'application/json');
			return res.end(JSON.stringify({ session_id: 'sess123', playback_url: `http://127.0.0.1:${dispatcharr.address().port}/proxy/catchup/${uuid}` }));
		}
		if (u.pathname === `/proxy/catchup/${uuid}`) {
			res.setHeader('content-type', 'video/mp2t');
			return res.end(Buffer.from([0x47, 1, 2, 3]));
		}
		if (u.pathname.startsWith('/api/catchup/sessions/')) { res.statusCode = 204; return res.end(); }
		res.statusCode = 404; return res.end();
	});

	const front = express();
	const local = await listen((req, res) => front(req, res));

	Object.assign(process.env, {
		NODE_ENV: 'test', PORT: String(local.address().port),
		DISPATCHARR_URL: `http://127.0.0.1:${dispatcharr.address().port}`,
		JELLYFIN_URL: 'http://127.0.0.1:1',
		DATA_DIR: directory, AUTH_DIR: directory,
		LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8'
	});
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'test', token: 'synthetic-secret' }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'test-key' }));
	(await import('./enabled-fixture.mjs')).enableIntegrations();
	front.use((await import('../server.mjs')).app);

	const base = `http://127.0.0.1:${local.address().port}`;
	const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });

	// Resolve the real item id (second-precision) from the catch-up list.
	const listBody = await (await fetch(base + '/api/catchup')).json();
	const itemId = listBody.channels[0].programmes[0].Id;

	const play = await post('/api/play', { id: itemId, quality: 8000000 });
	assert.equal(play.status, 200);
	const { session, url } = await play.json();
	assert.equal(typeof session, 'string');
	assert.ok(url.startsWith('/stream/'));

	// First stop: 204 and the session is gone (media reads now 410).
	assert.equal((await post('/api/sessions/' + session, { action: 'stop' })).status, 204);
	assert.equal((await fetch(base + url)).status, 410, 'media is no longer served after stop');

	// Second stop stays idempotent: 204.
	assert.equal((await post('/api/sessions/' + session, { action: 'stop' })).status, 204);
});
