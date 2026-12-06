/* Release 107: a live channel Dispatcharr refuses to open is counted honestly.
 *
 * `stats.failed` stays the sign-in failure count. A 502 answer from the play
 * route for a live/Dispatcharr channel adds one `play_failed` activity entry and
 * is reported as `stats.playFailed`; a normal play adds nothing. The record is
 * written from the route's own answer, so it needs no extra request and stores
 * no token, upstream URL or response body.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import http from 'node:http';
import express from 'express';
import { createActivity } from '../activity.mjs';

const CHANNEL = 'a1b2c3d4-0000-1111-2222-333344445555';
const JELLYFIN_ITEM = 'f'.repeat(32);
const log = [];

async function listen(app) {
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	log.push(server);
	return server;
}

test('the read-only summary reports play_failed separately from sign-in failures', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-play-failed-unit-107-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const activity = createActivity(directory);
	const identity = { local: true, home: false, ip: '127.0.0.1' };

	// A normal play is a play, never a failure.
	activity.record('playback', identity, { itemId: 'synthetic', title: 'Synthetic film', purpose: 'watch', state: 'ended' });
	activity.record('login_failed', identity, { reason: 'synthetic' });
	assert.deepEqual(activity.summary().stats, {
		active: 0, downloads: 0, plays: 1, failed: 1, playFailed: 0, remoteIps: 0
	});

	activity.record('play_failed', identity, { itemId: 'dispatch-live-' + CHANNEL, status: 502, reason: 'channel_unavailable' });
	const summary = activity.summary();
	assert.equal(summary.stats.playFailed, 1);
	assert.equal(summary.stats.failed, 1, 'a play failure never inflates the sign-in failure count');
	assert.equal(activity.snapshot().stats.playFailed, 1, 'the full snapshot exposes the same field');

	// The counter is rebuilt from retained events, so it survives a restart.
	activity.flush();
	assert.equal(createActivity(directory).summary().stats.playFailed, 1);
});

test('a 502 for a live channel records exactly one entry and a normal play records none', { timeout: 60000 }, async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-play-failed-route-107-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));

	// Dispatcharr: one channel in the playlist output; its stream refuses to open.
	let streamOpens = 0;
	const dispatcharr = express();
	const channelUrl = () => 'http://127.0.0.1:' + dispatcharrServer.address().port + '/proxy/ts/stream/' + CHANNEL;
	dispatcharr.get('/output/m3u', (req, res) => res.type('text/plain').send(
		'#EXTINF:-1 tvg-id="one.test" tvg-chno="1" group-title="Live",Test One\n' + channelUrl() + '\n'));
	dispatcharr.get('/proxy/ts/stream/:id', (req, res) => { streamOpens++; res.sendStatus(502); });
	const dispatcharrServer = await listen(dispatcharr);

	// Jellyfin: an ordinary live channel that plays, so "normal play" is real.
	const upstream = express();
	upstream.use(express.json());
	upstream.get('/Users/test/Items/:id', (req, res) => res.json({ Id: JELLYFIN_ITEM, Name: 'Test channel', Type: 'TvChannel', MediaType: 'Video',
		MediaSources: [{ Id: JELLYFIN_ITEM, Type: 'Placeholder', MediaStreams: [] }] }));
	upstream.get('/Items/:id/PlaybackInfo', (req, res) => res.json({ MediaSources: [{ Id: 'native_source', Type: 'Default', RequiresOpening: true, MediaStreams: [] }] }));
	upstream.post('/Items/:id/PlaybackInfo', (req, res) => res.json({ PlaySessionId: 'test-play', MediaSources: [{ Id: 'native_source', LiveStreamId: 'tuner/one',
		TranscodingUrl: `/Videos/${JELLYFIN_ITEM}/master.m3u8`, MediaStreams: [{ Type: 'Audio', Index: 1, Language: 'English' }] }] }));
	upstream.get('/Videos/:id/master.m3u8', (req, res) => res.type('application/vnd.apple.mpegurl').send('#EXTM3U\n#EXTINF:6,\nsegment.ts\n'));
	upstream.get('/Videos/:id/segment.ts', (req, res) => res.type('video/mp2t').send('live media bytes'));
	upstream.post('/LiveStreams/Close', (req, res) => res.sendStatus(204));
	upstream.post('/Sessions/Playing/Stopped', (req, res) => res.sendStatus(204));
	upstream.delete('/Videos/ActiveEncodings', (req, res) => res.sendStatus(204));
	const jellyfin = await listen(upstream);

	const front = await listen(() => {});
	t.after(() => { for (const server of log.splice(0)) { server.closeAllConnections?.(); server.close(); } });
	Object.assign(process.env, {
		NODE_ENV: 'test', PORT: String(front.address().port), DATA_DIR: directory, AUTH_DIR: directory,
		JELLYFIN_URL: 'http://127.0.0.1:' + jellyfin.address().port,
		DISPATCHARR_URL: 'http://127.0.0.1:' + dispatcharrServer.address().port,
		LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8'
	});
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'test', token: 'synthetic-secret' }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'fixture-only' }));
	(await import('./enabled-fixture.mjs')).enableIntegrations();
	const { app } = await import('../server.mjs');
	front.on('request', app);

	const base = 'http://127.0.0.1:' + front.address().port;
	const call = (route, body) => body === undefined
		? fetch(base + route)
		: fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });

	// A normal live play answers 200 and is not a failure of any kind.
	const normal = await call('/api/play', { id: JELLYFIN_ITEM });
	assert.equal(normal.status, 200);
	const playing = await normal.json();
	assert.equal(playing.live, true);
	assert.equal(playing.kind, 'hls');
	await call('/api/sessions/' + playing.session, { action: 'stop' });
	let summary = await (await call('/api/activity/summary')).json();
	assert.equal(summary.stats.playFailed, 0, 'a normal play records no play_failed entry');
	assert.equal(summary.stats.plays, 1);

	// A live channel Dispatcharr will not open answers 502 with the real message.
	const failed = await call('/api/play', { id: 'dispatch-live-' + CHANNEL });
	assert.equal(failed.status, 502);
	assert.equal((await failed.json()).error, 'Dispatcharr could not open this channel. Please try another channel.');
	assert.equal(streamOpens, 1, 'one bounded upstream attempt per play');

	summary = await (await call('/api/activity/summary')).json();
	assert.equal(summary.stats.playFailed, 1);
	assert.equal(summary.stats.failed, 0, 'failed still counts sign-in failures only');

	const events = JSON.parse(readFileSync(path.join(directory, 'activity.json'), 'utf8'));
	const recorded = events.filter(event => event.type === 'play_failed');
	assert.equal(recorded.length, 1, 'a 502 records exactly one entry');
	assert.equal(recorded[0].itemId, 'dispatch-live-' + CHANNEL);
	assert.equal(recorded[0].status, 502);
	const stored = JSON.stringify(recorded[0]);
	assert.ok(!stored.includes('fixture-only'), 'the Dispatcharr key is never stored');
	assert.ok(!stored.includes('/proxy/ts/stream'), 'no upstream stream URL is stored');

	// A second refused attempt adds exactly one more entry, never a duplicate.
	assert.equal((await call('/api/play', { id: 'dispatch-live-' + CHANNEL })).status, 502);
	summary = await (await call('/api/activity/summary')).json();
	assert.equal(summary.stats.playFailed, 2);
	assert.equal(JSON.parse(readFileSync(path.join(directory, 'activity.json'), 'utf8'))
		.filter(event => event.type === 'play_failed').length, 2);
});
