/* A resume request sends milliseconds; a heartbeat sends seconds. A VOD
 * session used to store the raw play request in both `position` and
 * `positionMs`, so a title resumed at 60 s and stopped before its first
 * heartbeat recorded 60000 seconds against a 6180-second film and looked
 * complete. `position` is seconds everywhere it is read; `positionMs` is the
 * only millisecond field.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createWorkerRegistry } from '../relay-media/registry.mjs';
import { createActivity } from '../activity.mjs';

const FILM_SECONDS = 6180;

async function harness() {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'vod-position-units-'));
	const uuid = 'c'.repeat(36);
	const movie = { id: 1, name: 'Resume Film', uuid, type: 'movie', duration_secs: FILM_SECONDS };
	const upstream = express();
	upstream.get('/api/vod/movies/1/', (req, res) => res.json(movie));
	upstream.get('/api/vod/movies/', (req, res) => res.json({ results: [movie] }));
	upstream.get('/api/vod/movies/1/provider-info/', (req, res) => res.json({}));
	const dispatcharr = upstream.listen(0, '127.0.0.1'); await once(dispatcharr, 'listening');
	const dispatcharrUrl = 'http://127.0.0.1:' + dispatcharr.address().port;

	const prepared = [], replaced = [], stopped = [];
	const workerControl = express(); workerControl.use(express.json());
	workerControl.post('/internal/worker/prepare', (req, res) => {
		prepared.push(req.body);
		res.json({ workerSessionId: 'vod-session-' + prepared.length, sessionUrl: '/relay-media/v1/s/v1.fake/index.m3u8',
			duration: FILM_SECONDS, audio: [], subtitles: [], subtitleIndex: -1, method: 'Transcode', videoCodec: 'h264', audioCodec: 'aac',
			position: req.body.position, quality: req.body.quality });
	});
	workerControl.post('/internal/worker/replace', (req, res) => {
		replaced.push(req.body);
		res.json({ workerSessionId: 'vod-session-replaced', sessionUrl: '/relay-media/v1/s/v1.fake/index.m3u8', duration: FILM_SECONDS,
			audio: [], subtitles: [], subtitleIndex: -1, method: 'Transcode', videoCodec: 'h264', audioCodec: 'aac',
			position: req.body.position, quality: req.body.quality });
	});
	workerControl.post('/internal/worker/stop', (req, res) => { stopped.push(req.body); res.json({ stopped: true }); });
	const control = workerControl.listen(0, '127.0.0.1'); await once(control, 'listening');

	const registry = createWorkerRegistry(directory);
	const enrolment = registry.createEnrolment();
	const keys = generateKeyPairSync('ed25519');
	registry.enrol({ token: enrolment.token, workerId: 'worker-vod', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }),
		controlUrl: 'http://127.0.0.1:' + control.address().port, mediaPrefix: '/relay-media', version: '0.26.13', capabilities: ['vod'] });
	registry.approve('worker-vod'); registry.touch('worker-vod', {});
	writeFileSync(path.join(directory, 'capabilities.json'), JSON.stringify({ library: false, vod: true, relayMedia: true }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'test-key' }));
	Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, AUTH_DIR: directory, DISPATCHARR_URL: dispatcharrUrl,
		PUBLIC_ORIGIN: 'https://watch.example.test', LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8', LOCAL_PLAYBACK_ORIGIN: 'http://127.0.0.1:8082' });

	const front = express(); const server = front.listen(0, '127.0.0.1'); await once(server, 'listening');
	process.env.PORT = String(server.address().port);
	const serverModule = await import('../server.mjs');
	front.use(serverModule.app);

	const base = 'http://127.0.0.1:' + server.address().port;
	const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
	return { directory, prepared, replaced, stopped, post, serverModule, cleanup() {
		server.closeAllConnections?.(); server.close(); control.closeAllConnections?.(); control.close();
		dispatcharr.closeAllConnections?.(); dispatcharr.close();
		rmSync(directory, { recursive: true, force: true });
	} };
}

// One server instance: ESM caches server.mjs, so its activity store is bound to
// the first DATA_DIR. Each scenario uses a fresh session over the same tree.
let fixture;
async function shared() { fixture ??= await harness(); return fixture; }
after(() => fixture?.cleanup());

// The ended record is written synchronously by activity.update, so a second
// activity instance over the same directory reads the persisted record.
function endedEvent(directory) {
	const events = JSON.parse(readFileSync(path.join(directory, 'activity.json'), 'utf8'));
	return events.filter(event => event.type === 'playback' && event.itemId === 'dispatch-movie-1').at(-1);
}

test('a resume stopped before the first heartbeat records 60 seconds, not 60000', { timeout: 60000 }, async () => {
	const f = await shared();
	const play = await f.post('/api/play', { id: 'dispatch-movie-1', relayMedia: true, position: 60000 });
	assert.equal(play.status, 200, await play.clone().text());
	const session = (await play.json()).session;
	assert.equal(f.prepared[0].position, 60000, 'the worker still receives the wire milliseconds');
	// A stop without a heartbeat must not inherit the request units.
	assert.equal((await f.post('/api/sessions/' + session, { action: 'stop' })).status, 204);

	const event = endedEvent(f.directory);
	assert.ok(event, 'the ended record exists');
	assert.equal(event.state, 'ended');
	assert.equal(event.position, 60, 'the ended record stores seconds');
	assert.equal(event.duration, FILM_SECONDS);
	const history = createActivity(f.directory).history({ local: true });
	const entry = history.find(item => item.itemId === 'dispatch-movie-1');
	assert.ok(entry, 'the title is in viewing history');
	assert.equal(entry.position, 60);
	assert.equal(entry.completed, false, 'a 60-second stop is not completion of a 6180-second film');
});

test('a later heartbeat replaces the creation value in seconds and the stop keeps it', { timeout: 60000 }, async () => {
	const f = await shared();
	const play = await f.post('/api/play', { id: 'dispatch-movie-1', relayMedia: true, position: 60000 });
	const session = (await play.json()).session;
	assert.equal((await f.post('/api/sessions/' + session, { action: 'progress', position: 62 })).status, 204);
	assert.equal((await f.post('/api/sessions/' + session, { action: 'stop' })).status, 204);

	const event = endedEvent(f.directory);
	assert.equal(event.position, 62, 'the heartbeat seconds replace the resume position');
	const entry = createActivity(f.directory).history({ local: true }).find(item => item.itemId === 'dispatch-movie-1');
	assert.equal(entry.completed, false);
});

test('a relay replacement stores its millisecond answer as seconds', { timeout: 60000 }, async () => {
	const f = await shared();
	const play = await f.post('/api/play', { id: 'dispatch-movie-1', relayMedia: true, position: 60000 });
	const session = (await play.json()).session;
	const replace = await f.post('/api/play', { id: 'dispatch-movie-1', relayMedia: true, replaceSession: session, position: 90000 });
	assert.equal(replace.status, 200, await replace.clone().text());
	assert.equal(f.replaced.at(-1).position, 90000, 'the worker still receives the replacement milliseconds');
	assert.equal((await f.post('/api/sessions/' + session, { action: 'stop' })).status, 204);

	const event = endedEvent(f.directory);
	assert.equal(event.position, 90, 'the replacement answer is converted to seconds once');
	const entry = createActivity(f.directory).history({ local: true }).find(item => item.itemId === 'dispatch-movie-1');
	assert.equal(entry.completed, false);
});

test('the direct session shape uses the same seconds contract', async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'vod-position-direct-'));
	const f = await shared();
	const fields = f.serverModule.vodSessionPosition(60000);
	assert.deepEqual(fields, { position: 60, positionMs: 60000 });
	assert.equal(f.serverModule.sessionPositionSeconds({ ...fields, direct: {}, vod: true }), 60);
	assert.equal(f.serverModule.sessionPositionSeconds({ position: 60, positionMs: 60000 }), 60);
	// A direct session carries these fields while its own file/segment stream is
	// open; the ended record is the same activity update used by the relay path.
	const activity = createActivity(directory);
	activity.begin('direct', { local: true }, { Id: 'dispatch-movie-9', Name: 'Direct Film', Type: 'Movie', RunTimeTicks: FILM_SECONDS * 1e7 });
	activity.update('direct', { state: 'ended', position: f.serverModule.sessionPositionSeconds({ ...fields, direct: {}, vod: true }) });
	const entry = activity.history({ local: true }).find(item => item.itemId === 'dispatch-movie-9');
	assert.equal(entry.position, 60);
	assert.equal(entry.completed, false);
	rmSync(directory, { recursive: true, force: true });
});
