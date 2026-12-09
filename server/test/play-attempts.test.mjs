import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

test('an app play attempt survives response loss and concurrent transport retries with one screen', { timeout: 15000 }, async t => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'play-attempt-'));
	const servers = [];
	t.after(() => {
		for (const server of servers) { server.closeAllConnections(); server.close(); }
		rmSync(directory, { recursive: true, force: true });
	});
	async function listen(handler) {
		const server = http.createServer(handler);
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		servers.push(server);
		return server;
	}
	const id = '1'.repeat(32);
	const deviceId = '2'.repeat(32);
	const token = 'a'.repeat(64);
	const otherId = '3'.repeat(32);
	const otherToken = 'b'.repeat(64);
	let calls = 0;
	let barrier;
	let audioLabel = 'Fixture audio';
	const upstream = await listen((req, res) => {
		if (req.url.startsWith('/Users/')) {
			calls++;
			const reply = () => res.end(JSON.stringify({ Id: id, Name: 'Fixture', Type: 'Movie', RunTimeTicks: 600000000, MediaSources: [{ Id: 'source' }] }));
			if (barrier) return barrier(reply);
			return reply();
		}
		if (req.url.includes('/PlaybackInfo')) return res.end(JSON.stringify({ PlaySessionId: 'fixture', MediaSources: [{ Id: 'source', Container: 'mp4', TranscodingUrl: `/Videos/${id}/master.m3u8`, MediaStreams: [{ Type: 'Audio', Index: 1, DisplayTitle: audioLabel }] }] }));
		res.writeHead(204).end();
	});
	const local = await listen();
	const remote = await listen();
	const retryTransport = await listen();
	const origin = server => `http://127.0.0.1:${server.address().port}`;
	Object.assign(process.env, {
		NODE_ENV: 'test', PORT: String(local.address().port), AUTH_DIR: directory, DATA_DIR: directory,
		JELLYFIN_URL: origin(upstream), LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8', PUBLIC_ORIGIN: 'https://remote.test'
	});
	const digest = value => createHash('sha256').update(value).digest('hex');
	const now = Date.now();
	const approved = device => ({ id: device, name: 'Fixture phone', status: 'approved', role: 'viewer', created: now, approved: now, expires: now + 3600000 });
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'test', token: 'fixture-only' }));
	writeFileSync(path.join(directory, 'apps.json'), JSON.stringify({ [digest(token)]: approved(deviceId), [digest(otherToken)]: approved(otherId) }));
	writeFileSync(path.join(directory, 'account-limits.json'), JSON.stringify({ accounts: { [`device:${deviceId}`]: { minutes: 0, downloads: true, maxSessions: 1 } } }));
	(await import('./enabled-fixture.mjs')).enableIntegrations();
	const { app } = await import('../server.mjs');
	for (const server of [local, remote, retryTransport]) server.on('request', app);
	const headers = (server, bearer = token) => ({ 'Content-Type': 'application/json', Origin: origin(server), Authorization: `Bearer ${bearer}` });
	const request = (route, body, server = remote, bearer = token) => fetch(origin(server) + route, {
		method: body === undefined ? 'GET' : 'POST', headers: headers(server, bearer), body: body === undefined ? undefined : JSON.stringify(body)
	});
	const screens = async () => (await (await request('/api/viewing-status')).json()).activeSessions;
	const play = { id, position: 12, playAttemptId: randomUUID() };
	assert.equal((await (await request('/api/capabilities')).json()).playAttemptId, true);

	const { promise: preparing, resolve: entered } = Promise.withResolvers();
	const { promise: retryArrived, resolve: retryEntered } = Promise.withResolvers();
	retryTransport.on('request', req => { if (req.url === '/api/play') retryEntered(); });
	barrier = entered;
	const firstTransport = http.request(origin(local) + '/api/play', { method: 'POST', headers: headers(local) });
	firstTransport.on('error', () => {});
	firstTransport.end(JSON.stringify(play));
	const finishPreparation = await preparing;
	firstTransport.destroy();
	const retry = request('/api/play', play, retryTransport);
	await retryArrived;
	barrier = null;
	finishPreparation();
	const accepted = await retry;
	assert.equal(accepted.status, 200);
	const session = await accepted.json();
	assert.ok(session.session);
	assert.equal(calls, 1, 'the source was prepared only once');
	assert.equal(await screens(), 1, 'the public fallback reserves a screen for the existing LAN preparation');
	const replay = await request('/api/play', play);
	assert.equal(replay.status, 200);
	assert.deepEqual(await replay.json(), session);
	assert.equal(calls, 1);

	const mismatch = await request('/api/play', { ...play, position: 14 });
	assert.equal(mismatch.status, 409);
	assert.equal((await mismatch.json()).code, 'PLAY_ATTEMPT_MISMATCH');
	const overCap = await request('/api/play', { ...play, playAttemptId: randomUUID() });
	assert.equal(overCap.status, 429);
	const overCapBody = await overCap.json();
	assert.equal(overCapBody.code, 'SESSION_LIMIT');
	assert.equal(overCapBody.retry, true, 'the retry hint survives the play-attempt transport');
	assert.equal(overCapBody.retryAfter, 5);
	assert.equal(calls, 1);

	const other = await request('/api/play', play, retryTransport, otherToken);
	assert.equal(other.status, 200);
	const independent = await other.json();
	assert.notEqual(independent.session, session.session);
	assert.equal((await request(`/api/sessions/${independent.session}`, { action: 'stop' }, retryTransport, otherToken)).status, 204);
	assert.equal((await request(`/api/sessions/${session.session}`, { action: 'stop' })).status, 204);
	assert.equal(await screens(), 0);
	const stoppedReplay = await request('/api/play', play);
	assert.equal(stoppedReplay.status, 409);
	assert.equal((await stoppedReplay.json()).code, 'PLAY_ATTEMPT_EXPIRED');
	assert.equal(calls, 2, 'the stopped attempt must not prepare again');

	audioLabel = 'A'.repeat(40 * 1024);
	const completedPlay = { ...play, playAttemptId: randomUUID() };
	await new Promise((resolve, reject) => {
		const discarded = http.request(origin(remote) + '/api/play', { method: 'POST', headers: headers(remote) }, res => {
			assert.equal(res.statusCode, 200);
			res.destroy();
			resolve();
		});
		discarded.on('error', reject);
		discarded.end(JSON.stringify(completedPlay));
	});
	const completedReplay = await request('/api/play', completedPlay, retryTransport);
	assert.equal(completedReplay.status, 200);
	assert.equal(calls, 3, 'a completed response whose body was lost must reuse the preparation');
	assert.equal(await screens(), 1);
	const completedSession = await completedReplay.json();
	assert.equal(completedSession.audio[0].label, audioLabel, 'large valid results remain replayable');
	assert.equal((await request(`/api/sessions/${completedSession.session}`, { action: 'stop' })).status, 204);
});
