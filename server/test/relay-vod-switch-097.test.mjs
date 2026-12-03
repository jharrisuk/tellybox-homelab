import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { createRelayMediaService } from '../relay-media/install.mjs';
import { createRelayWorker } from '../../relay/worker/worker.mjs';
import { readPublicKey } from '../relay-media/protocol.mjs';

test('a relayed VOD stall returns VOD_SOURCE_SWITCH, not a generic 502', async t => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'relay-vod-switch-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	let now = 1_000_000;
	const accountKey = 'person:' + 'a'.repeat(32);
	const accountLimits = { key: () => accountKey, status: () => ({ minutes: 0, seconds: 0, dailyMinutes: 0, dailySeconds: 0 }),
		viewing: () => ({ remainingSeconds: null }), charge: () => {} };
	const service = createRelayMediaService({ directory, accountLimits, clock: () => now, publicOrigin: 'https://watch.example.test' });
	const enrolment = service.registry.createEnrolment();
	const workerKeys = generateKeyPairSync('ed25519');
	const stall = () => Object.assign(Error('The provider stream stalled. Try playing again.'), { status: 502, code: 'VOD_PRODUCER_STALL' });
	const worker = createRelayWorker({
		workerId: 'relay-worker-vod',
		mainControlPublicKey: readPublicKey(service.keys.control.publicPem),
		mainMediaPublicKey: readPublicKey(service.keys.media.publicPem),
		workerPrivateKey: workerKeys.privateKey,
		players: {
			probe: async () => ({ duration: 600, audio: [{ index: 1, label: 'English', selected: true }], subtitles: [], subtitleIndex: -1, method: 'Transcode' }),
			start: async () => ({ read: async () => { throw stall(); }, stop: async () => {}, diagnostics: () => '' })
		},
		upstream: { health: async () => true, recordingFile: async () => new Response('') },
		clock: () => now, heartbeatEnabled: false, maxSessions: 3
	});
	const control = worker.controlServer(), media = worker.mediaServer();
	control.listen(0, '127.0.0.1'); media.listen(0, '127.0.0.1');
	await Promise.all([once(control, 'listening'), once(media, 'listening')]);
	worker.start();
	t.after(async () => { await worker.close(); control.closeAllConnections?.(); media.closeAllConnections?.(); control.close(); media.close(); });
	service.registry.enrol({ token: enrolment.token, workerId: 'relay-worker-vod', publicKey: workerKeys.publicKey.export({ type: 'spki', format: 'pem' }),
		controlUrl: 'http://127.0.0.1:' + control.address().port, mediaPrefix: '/relay-media', version: '0.26.97', capabilities: ['vod'] });
	service.approve('relay-worker-vod');
	service.manager.workerHeartbeat({ workerId: 'relay-worker-vod', body: { bytesOutTotal: 0, leases: [] } });

	const vod = await service.prepare({ session: { id: 'session-vod' }, viewer: { key: accountKey }, itemId: 'dispatch-movie-1',
		mode: 'vod', params: { type: 'movie', uuid: 'c'.repeat(36) }, quality: 8000000, position: 42, onRelease: () => {} });
	assert.equal(vod.mediaRoute, 'relay');

	const response = await fetch('http://127.0.0.1:' + media.address().port + vod.url);
	assert.equal(response.status, 409);
	assert.deepEqual(await response.json(), { error: 'Trying another source.', code: 'VOD_SOURCE_SWITCH', retry: true, remaining: 1 });
});
