import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createWorkerRegistry } from '../relay-media/registry.mjs';

// Real /api/play through prepareVod's relay branch with a scripted worker control
// peer. The first provider candidate fails and the ordered failover must reach the
// next candidate exactly like the direct path, while compatibility/capability 409s
// stop immediately and never leak a lease. Episode account/stream pinning stays off.
const uuidFilm = 'c'.repeat(36);
const uuidCompat = 'd'.repeat(36);
const uuidEpisode = 'e'.repeat(36);
const relation = (id, accountId, name, priority, streamId) => ({ id, m3u_account: { id: accountId, name, priority, is_active: true }, stream_id: streamId });

test('relay VOD fails over ordered provider candidates, stops on compatibility 409 and keeps episode params unpinned', async t => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'relay-vod-failover-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const film = { id: 1, name: 'Failover Film', uuid: uuidFilm, type: 'movie' };
	const compat = { id: 3, name: 'Compat Film', uuid: uuidCompat, type: 'movie' };
	const episode = { id: 42, name: 'Pilot', uuid: uuidEpisode, series: { id: 7, name: 'Failover Show' }, season_number: 1, episode_number: 1,
		providers: [relation(40, 7, 'Episode provider', 10, '42')] };
	const upstream = express();
	upstream.get('/api/vod/movies/1/', (req, res) => res.json(film));
	upstream.get('/api/vod/movies/3/', (req, res) => res.json(compat));
	upstream.get('/api/vod/movies/', (req, res) => res.json({ results: [film, compat] }));
	upstream.get('/api/vod/movies/1/providers/', (req, res) => res.json([relation(20, 3, 'Provider B', 20, 'b20'), relation(21, 17, 'Provider A', 5, 'a5')]));
	upstream.get('/api/vod/movies/3/providers/', (req, res) => res.json([relation(30, 30, 'Provider C', 20, 'c20'), relation(31, 31, 'Provider D', 5, 'd5')]));
	upstream.get('/api/vod/series/7/episodes/', (req, res) => res.json({ results: [episode] }));
	const dispatcharr = upstream.listen(0, '127.0.0.1'); await once(dispatcharr, 'listening');
	const dispatcharrUrl = 'http://127.0.0.1:' + dispatcharr.address().port;
	const prepared = [], stops = [];
	const workerControl = express(); workerControl.use(express.json());
	workerControl.post('/internal/worker/prepare', (req, res) => {
		prepared.push(req.body);
		const params = req.body.modeParameters || {};
		// A retryable provider/input failure on the first failover candidate.
		if (params.account === 3) return res.status(502).json({ error: 'Provider input failed.', code: 'VOD_ENCODER_INPUT_OPEN' });
		// A one-shot compatibility contract that must not switch providers.
		if (params.account === 30) return res.status(409).json({ error: 'This title needs compatibility playback.', code: 'VOD_COMPATIBILITY_REQUIRED' });
		res.json({ workerSessionId: 'vod-session', sessionUrl: '/relay-media/v1/s/v1.fake/index.m3u8', duration: 120, audio: [], subtitles: [],
			subtitleIndex: -1, method: 'Transcode', videoCodec: 'h264', audioCodec: 'aac', position: req.body.position, quality: req.body.quality });
	});
	workerControl.post('/internal/worker/replace', (req, res) => res.json({ workerSessionId: 'vod-session-2', sessionUrl: '/relay-media/v1/s/v1.fake/index.m3u8', duration: 120, audio: [], subtitles: [] }));
	workerControl.post('/internal/worker/stop', (req, res) => { stops.push(req.body); res.json({ stopped: true }); });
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
		PUBLIC_ORIGIN: 'https://watch.example.test', LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8', LOCAL_PLAYBACK_ORIGIN: 'http://127.0.0.1:8082',
		RELAY_WORKER_ALLOWED_IP: '127.0.0.1' });
	const front = express(); const server = front.listen(0, '127.0.0.1'); await once(server, 'listening');
	process.env.PORT = String(server.address().port);
	t.after(() => { server.closeAllConnections?.(); server.close(); control.closeAllConnections?.(); control.close(); dispatcharr.closeAllConnections?.(); dispatcharr.close(); });
	front.use((await import('../server.mjs')).app);
	const base = 'http://127.0.0.1:' + server.address().port;
	const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
	const activeLeases = async () => (await (await fetch(base + '/internal/worker/health')).json()).sessions;

	// A compatibility 409 on the first candidate must not try the next provider and
	// must leave no lease behind.
	const compatResponse = await post('/api/play', { id: 'dispatch-movie-3', relayMedia: true });
	assert.equal(compatResponse.status, 409, await compatResponse.clone().text());
	assert.equal((await compatResponse.json()).code, 'VOD_COMPATIBILITY_REQUIRED');
	assert.equal(prepared.length, 1, 'only the first candidate was prepared');
	assert.equal(prepared[0].modeParameters.account, 30);
	assert.ok(prepared.every(entry => entry.modeParameters.account !== 31), 'the second provider was not tried');
	assert.equal(await activeLeases(), 0, 'a compatibility failure leaves no lease');

	// A retryable first-candidate failure advances to the second provider, whose
	// account/stream/uuid reach the worker and name the response; one lease remains.
	const failover = await post('/api/play', { id: 'dispatch-movie-1', relayMedia: true });
	assert.equal(failover.status, 200, await failover.clone().text());
	const failoverBody = await failover.json();
	assert.equal(failoverBody.provider, 'Provider A', 'the response names the provider that actually started');
	assert.equal(prepared.length, 3, 'the failed first candidate and the winning second candidate were prepared');
	assert.equal(prepared[1].modeParameters.account, 3, 'the first candidate was tried first');
	assert.equal(prepared[2].modeParameters.account, 17, 'the second candidate account reached the worker');
	assert.equal(prepared[2].modeParameters.streamId, 'a5', 'the second candidate stream id reached the worker');
	assert.equal(prepared[2].modeParameters.uuid, uuidFilm, 'the title uuid reached the worker');
	assert.equal(await activeLeases(), 1, 'only the winning lease is active');

	// An episode keeps the historical {type,uuid,provider} shape: the worker does not
	// support episode account/stream pinning, so those keys must not be forwarded.
	const episodeResponse = await post('/api/play', { id: 'dispatch-episode-42-7', relayMedia: true });
	assert.equal(episodeResponse.status, 200, await episodeResponse.clone().text());
	assert.equal((await episodeResponse.json()).provider, 'Episode provider');
	const episodeParams = prepared.at(-1).modeParameters;
	assert.equal(episodeParams.type, 'episode');
	assert.equal(episodeParams.uuid, uuidEpisode);
	assert.equal(episodeParams.provider, 'Episode provider');
	assert.equal(Object.hasOwn(episodeParams, 'account'), false, 'episode account pinning stays off the relay worker');
	assert.equal(Object.hasOwn(episodeParams, 'streamId'), false, 'episode stream pinning stays off the relay worker');
	assert.equal(await activeLeases(), 2, 'the episode added exactly one lease');
});
