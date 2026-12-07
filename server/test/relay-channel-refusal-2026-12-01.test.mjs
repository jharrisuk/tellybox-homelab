/* A relay worker projects a channel-open refusal through its control boundary
 * as a 503. That refusal used to disappear from the play-failure count, which
 * only recognised a direct 502 with a particular message. It is now one typed
 * channel-open record per logical attempt. Capacity, authentication and
 * worker-unavailability refusals stay separate and are never counted as a
 * channel fault, and no worker text, URL or credential enters the record.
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

const CHANNEL = 'a1b2c3d4-0000-1111-2222-333344445555';
const SECRET = 'https://10.9.8.7/proxy/ts/stream/' + CHANNEL + '?api_key=top-secret-value';

async function harness() {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'relay-channel-refusal-'));
	const dispatcharr = express();
	dispatcharr.get('/output/m3u', (req, res) => {
		const url = 'http://127.0.0.1:' + dispatcharrServer.address().port + '/proxy/ts/stream/' + CHANNEL;
		res.type('text/plain').send(`#EXTM3U\n#EXTINF:-1 tvg-id="one.test" tvg-chno="1" group-title="Live",Test One\n${url}\n`);
	});
	const dispatcharrServer = dispatcharr.listen(0, '127.0.0.1'); await once(dispatcharrServer, 'listening');
	const dispatcharrUrl = 'http://127.0.0.1:' + dispatcharrServer.address().port;

	let refusal = { status: 503, body: { error: `Dispatcharr could not open this channel. ${SECRET}`, code: 'RELAY_PLAYER' } };
	const attempts = [];
	const workerControl = express(); workerControl.use(express.json());
	workerControl.post('/internal/worker/prepare', (req, res) => {
		attempts.push(req.body);
		res.status(refusal.status).json(refusal.body);
	});
	workerControl.post('/internal/worker/stop', (req, res) => res.json({ stopped: true }));
	const control = workerControl.listen(0, '127.0.0.1'); await once(control, 'listening');

	const registry = createWorkerRegistry(directory);
	const enrolment = registry.createEnrolment();
	const keys = generateKeyPairSync('ed25519');
	registry.enrol({ token: enrolment.token, workerId: 'worker-live', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }),
		controlUrl: 'http://127.0.0.1:' + control.address().port, mediaPrefix: '/relay-media', version: '0.26.13', capabilities: ['live'] });
	registry.approve('worker-live'); registry.touch('worker-live', {});
	writeFileSync(path.join(directory, 'capabilities.json'), JSON.stringify({ live: true, relayMedia: true }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'test-key' }));
	Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, AUTH_DIR: directory, DISPATCHARR_URL: dispatcharrUrl,
		PUBLIC_ORIGIN: 'https://watch.example.test', LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8', LOCAL_PLAYBACK_ORIGIN: 'http://127.0.0.1:8082',
		RELAY_WORKER_ALLOWED_IP: '127.0.0.1' });

	const front = express(); const server = front.listen(0, '127.0.0.1'); await once(server, 'listening');
	process.env.PORT = String(server.address().port);
	front.use((await import('../server.mjs')).app);
	const base = 'http://127.0.0.1:' + server.address().port;
	return {
		directory, attempts,
		setRefusal(next) { refusal = next; },
		post: (route, body) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) }),
		get: route => fetch(base + route),
		cleanup() {
			server.closeAllConnections?.(); server.close(); control.closeAllConnections?.(); control.close();
			dispatcharrServer.closeAllConnections?.(); dispatcharrServer.close();
			rmSync(directory, { recursive: true, force: true });
		}
	};
}

let fixture;
async function shared() { fixture ??= await harness(); return fixture; }
after(() => fixture?.cleanup());

function channelRecords(directory) {
	const events = JSON.parse(readFileSync(path.join(directory, 'activity.json'), 'utf8'));
	return events.filter(event => event.type === 'play_failed' && event.itemId === 'dispatch-live-' + CHANNEL);
}

test('a relay 503 channel-open refusal is recorded once and stays bounded', { timeout: 60000 }, async () => {
	const f = await shared();
	const response = await f.post('/api/play', { id: 'dispatch-live-' + CHANNEL, relayMedia: true });
	assert.equal(response.status, 503, await response.clone().text());
	const body = await response.json();
	assert.equal(body.error, 'The relay worker could not open this channel. Please try another channel.');
	assert.equal(body.code, 'RELAY_PLAYER');
	assert.doesNotMatch(JSON.stringify(body), /https?:|top-secret|proxy\/ts/i);

	const records = channelRecords(f.directory);
	assert.equal(records.length, 1, 'exactly one typed record per logical attempt');
	assert.equal(records[0].category, 'channel_open_refused');
	assert.equal(records[0].status, 503);
	assert.equal(records[0].reason, 'channel_unavailable');
	const stored = JSON.stringify(records[0]);
	assert.ok(!stored.includes(SECRET), 'no upstream URL or credential is stored');
	assert.ok(!stored.includes('top-secret'));
	assert.ok(!stored.includes('Dispatcharr could not open'), 'worker text never reaches activity');

	const summary = await (await f.get('/api/activity/summary')).json();
	assert.equal(summary.stats.playFailed, 1);
	assert.equal(summary.stats.failed, 0);
});

test('capacity, auth and worker-unavailability refusals are not counted as channel faults', { timeout: 60000 }, async () => {
	const f = await shared();
	f.setRefusal({ status: 429, body: { error: `All slots busy at ${SECRET}`, code: 'RELAY_CAPACITY' } });
	const capacity = await f.post('/api/play', { id: 'dispatch-live-' + CHANNEL, relayMedia: true });
	assert.equal(capacity.status, 429);
	assert.equal((await capacity.json()).error, 'All relay playback slots are busy. Stop another stream and try again.');

	f.setRefusal({ status: 401, body: { error: `Worker key rejected for ${SECRET}`, code: 'RELAY_WORKER_AUTH' } });
	const auth = await f.post('/api/play', { id: 'dispatch-live-' + CHANNEL, relayMedia: true });
	assert.equal(auth.status, 503);
	assert.equal((await auth.json()).error, 'The relay worker refused this playback request.');

	f.setRefusal({ status: 503, body: { error: `Main control stale ${SECRET}`, code: 'RELAY_CONTROL_STALE' } });
	const unavailable = await f.post('/api/play', { id: 'dispatch-live-' + CHANNEL, relayMedia: true });
	assert.equal(unavailable.status, 503);
	assert.equal((await unavailable.json()).error, 'The relay worker is not ready for playback. Relay playback is unavailable; main media was not used.');

	assert.equal(channelRecords(f.directory).length, 1, 'none of these is a channel-open refusal');
	const summary = await (await f.get('/api/activity/summary')).json();
	assert.equal(summary.stats.playFailed, 1);
});

test('a second refused attempt adds exactly one more record', { timeout: 60000 }, async () => {
	const f = await shared();
	f.setRefusal({ status: 503, body: { error: `Dispatcharr could not open this channel. ${SECRET}`, code: 'RELAY_PLAYER' } });
	assert.equal((await f.post('/api/play', { id: 'dispatch-live-' + CHANNEL, relayMedia: true })).status, 503);
	assert.equal(channelRecords(f.directory).length, 2);
	const summary = await (await f.get('/api/activity/summary')).json();
	assert.equal(summary.stats.playFailed, 2);
});
