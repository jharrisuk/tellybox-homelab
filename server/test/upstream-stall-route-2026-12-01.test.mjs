import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';

// Fix 4 at the route level: an upstream that sends headers and then stalls must
// end the client response within the body-idle deadline, and an oversized
// playlist must be rejected instead of buffered whole.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a stalled playlist ends the response; an oversized playlist is rejected', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'jserver-upstream-stall-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const id = 'a'.repeat(32), sourceId = 'native_stall_source';
	let mode = 'stall', playlistBytes = 0, requests = 0;
	const upstream = express(); upstream.use(express.json());
	upstream.get('/Users/test/Items/:id', (req, res) => res.json({ Id: id, Name: 'Test channel', Type: 'TvChannel', MediaType: 'Video',
		MediaSources: [{ Id: id, Type: 'Placeholder', MediaStreams: [] }] }));
	upstream.get('/Items/:id/PlaybackInfo', (req, res) => res.json({ MediaSources: [{ Id: sourceId, Type: 'Default', RequiresOpening: true, MediaStreams: [] }] }));
	upstream.post('/Items/:id/PlaybackInfo', (req, res) => res.json({ PlaySessionId: 'stall-play',
		MediaSources: [{ Id: sourceId, LiveStreamId: 'tuner/stall', TranscodingUrl: `/Videos/${id}/master.m3u8?api_key=secret`, MediaStreams: [] }] }));
	upstream.get('/Videos/:id/master.m3u8', (req, res) => {
		requests++;
		res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
		res.flushHeaders();
		if (mode === 'stall') {
			// Headers, one line, then no further bytes and no end.
			playlistBytes += 8;
			res.write('#EXTM3U\n');
			req.on('close', () => {});
			return;
		}
		let sent = 0;
		const timer = setInterval(() => {
			if (sent >= 16) { clearInterval(timer); res.end(); return; }
			sent++;
			playlistBytes += 1024;
			try { res.write(Buffer.alloc(1024, 35)); } catch { clearInterval(timer); }
		}, 5);
		res.on('close', () => clearInterval(timer));
	});
	upstream.post('/LiveStreams/Close', (req, res) => res.sendStatus(204));
	upstream.post('/Sessions/Playing/Stopped', (req, res) => res.sendStatus(204));
	upstream.delete('/Videos/ActiveEncodings', (req, res) => res.sendStatus(204));
	const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
	const jellyfin = await listen(upstream);
	const front = express(); const local = await listen(front);
	t.after(() => { for (const server of [local, jellyfin]) { server.closeAllConnections(); server.close(); } });
	Object.assign(process.env, { NODE_ENV: 'test', PORT: String(local.address().port), JELLYFIN_URL: `http://127.0.0.1:${jellyfin.address().port}`,
		DATA_DIR: directory, AUTH_DIR: directory, LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8',
		// The route must enforce these in production; the test only shortens them.
		MEDIA_BODY_IDLE_MS: '300', MEDIA_OPEN_TIMEOUT_MS: '1500', MEDIA_PLAYLIST_LIMIT_BYTES: '4096' });
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'test', token: 'synthetic-secret' }));
	(await import('./enabled-fixture.mjs')).enableIntegrations();
	front.use((await import('../server.mjs')).app);
	const base = `http://127.0.0.1:${local.address().port}`;
	const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });

	const play = await (await post('/api/play', { id })).json();
	assert.equal(play.kind, 'hls');
	const started = Date.now();
	const stalled = await fetch(base + play.url);
	const elapsed = Date.now() - started;
	assert.equal(stalled.status, 504, 'a stalled body ends in a definitive timeout response');
	assert.match(await stalled.text(), /timed out/i);
	assert.ok(elapsed < 3000, `answered after the idle deadline (${elapsed}ms)`);
	assert.equal(requests, 1);

	// The session is still usable: the handler finished and released its controller.
	const stopped = await post('/api/sessions/' + play.session, { action: 'stop' });
	assert.equal(stopped.status, 204);

	// An oversized playlist is rejected, never buffered whole.
	mode = 'large';
	const limited = await (await post('/api/play', { id })).json();
	const oversized = await fetch(base + limited.url);
	assert.equal(oversized.status, 502);
	assert.match(await oversized.text(), /interrupted/i);
	assert.ok(playlistBytes >= 4096, 'the upstream did produce more than the limit');
	await sleep(20);
	await post('/api/sessions/' + limited.session, { action: 'stop' });
});
