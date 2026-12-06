import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createRelayMedia } from '../relay-media/manager.mjs';
import { readMediaToken } from '../relay-media/protocol.mjs';

// Fixes 1 and 2: relay replacement is serialized per lease and only the reply
// for the current generation is applied; capacity is reserved before the first
// await so concurrent preparations cannot all pass the same empty check.

const now = 1_700_000_000_000;
const accountKey = 'person:' + 'a'.repeat(32);
const WORKER = { workerId: 'relay-worker-test', controlUrl: 'http://127.0.0.1:9', fingerprint: 'fp', lastSeen: now };

function mainKeys() {
	const control = generateKeyPairSync('ed25519');
	const media = generateKeyPairSync('ed25519');
	return { control: { privateKey: control.privateKey, publicKey: control.publicKey },
		media: { privateKey: media.privateKey, publicKey: media.publicKey } };
}

function relay(fetcher, { maxSessions = 3 } = {}) {
	return createRelayMedia({ directory: 'unused', registry: { approved: () => WORKER }, mainKeys: mainKeys(),
		accountLimits: { key: () => accountKey, relayBudget: () => ({ remainingSeconds: null, unlimited: true }) },
		clock: () => now, fetcher, maxSessions });
}

const reply = (workerSessionId, url) => ({ workerSessionId, sessionUrl: `/relay-media/v1/s/${url}/index.m3u8`,
	method: 'Transcode', duration: 0, audio: [], subtitles: [], subtitleIndex: -1, position: 0 });
const json = data => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
const flush = () => new Promise(resolve => setImmediate(resolve));
const isReplace = url => String(url).endsWith('/internal/worker/replace');

function request(index) {
	return { session: { id: 'session-' + index }, viewer: {}, itemId: 'dispatch-live-' + 'b'.repeat(36),
		mode: 'live', params: { channelId: 'c'.repeat(36) }, quality: 8000000 };
}

test('replacements for one lease are serialized and the newer reply owns the URL and session', async () => {
	const queue = [];
	const fetcher = (url, options) => isReplace(url)
		? new Promise(resolve => queue.push({ body: JSON.parse(options.body), resolve, sent: true }))
		: Promise.resolve(json(reply('ws-0', 'gen0')));
	const media = relay(fetcher);
	const lease = await media.prepare(request(0));
	const entry = media.leases.get(lease.leaseId);
	assert.equal(entry.workerSessionId, 'ws-0');

	const older = media.replace(lease.leaseId, { position: 10 });
	await flush();
	const newer = media.replace(lease.leaseId, { position: 20 });
	await flush();
	// Only one replacement is in flight; the second waits for the first to settle.
	assert.equal(queue.length, 1, 'a second replacement must not be sent concurrently');
	assert.equal(queue[0].body.generation, 2);

	const byGeneration = generation => queue.find(entry => entry.body.generation === generation);
	byGeneration(2).resolve(json(reply('ws-old', 'old')));
	await older;
	assert.equal(entry.sessionUrl, '/relay-media/v1/s/old/index.m3u8');
	await flush();
	assert.ok(byGeneration(3), 'the queued replacement starts after the first settles');
	assert.equal(byGeneration(3).body.generation, 3);

	// Resolve the second with the newer worker session.
	byGeneration(3).resolve(json(reply('ws-new', 'new')));
	const applied = await newer;
	assert.equal(applied.url, '/relay-media/v1/s/new/index.m3u8');
	assert.equal(entry.sessionUrl, '/relay-media/v1/s/new/index.m3u8');
	assert.equal(entry.workerSessionId, 'ws-new');
	assert.equal(entry.generation, 3);
	// The capability always matches the generation it was minted for.
	assert.equal(readMediaToken(entry.capability).payload.generation, entry.generation);
	assert.equal(readMediaToken(entry.capability).payload.leaseId, lease.leaseId);
});

test('a rejected replacement restores the lease byte for byte', async () => {
	let rejectReplacement = false;
	const fetcher = (url) => {
		if (!isReplace(url)) return Promise.resolve(json(reply('ws-0', 'gen0')));
		if (rejectReplacement) return Promise.resolve(new Response(JSON.stringify({ error: 'worker refused' }), { status: 502 }));
		return Promise.resolve(json(reply('ws-1', 'gen1')));
	};
	const media = relay(fetcher);
	const lease = await media.prepare(request(0));
	const entry = media.leases.get(lease.leaseId);
	const before = { generation: entry.generation, capability: entry.capability, quality: entry.quality,
		audioIndex: entry.audioIndex, subtitleIndex: entry.subtitleIndex, externalSubtitle: entry.externalSubtitle,
		capabilities: entry.capabilities, position: entry.position, params: entry.params };

	rejectReplacement = true;
	await assert.rejects(() => media.replace(lease.leaseId, { quality: 2000000, position: 42, subtitleIndex: 3,
		externalSubtitle: 'WEBVTT\n\n', capabilities: { videoCodecs: ['h264'] }, compatibility: true }));

	assert.equal(entry.generation, before.generation, 'a failed replacement does not keep its generation bump');
	assert.equal(entry.capability, before.capability, 'the capability is restored, not left ahead of the generation');
	assert.equal(entry.quality, before.quality);
	assert.equal(entry.position, before.position);
	assert.equal(entry.subtitleIndex, before.subtitleIndex);
	assert.equal(entry.audioIndex, before.audioIndex);
	assert.equal(entry.externalSubtitle, before.externalSubtitle);
	assert.equal(entry.capabilities, before.capabilities);
	assert.equal(entry.params, before.params, 'params is restored to the original object');
	assert.deepEqual(entry.params, before.params);
	assert.equal(readMediaToken(entry.capability).payload.generation, entry.generation);
	assert.equal(entry.sessionUrl, '/relay-media/v1/s/gen0/index.m3u8');

	// The lease is still usable afterwards.
	rejectReplacement = false;
	const applied = await media.replace(lease.leaseId, { position: 7 });
	assert.equal(applied.generation, 2);
	assert.equal(entry.generation, 2);
	assert.equal(entry.sessionUrl, '/relay-media/v1/s/gen1/index.m3u8');
});

test('concurrent preparations cannot exceed the slot cap', async () => {
	const gates = [];
	const media = relay(() => new Promise(resolve => gates.push(resolve)), { maxSessions: 3 });
	const requests = [0, 1, 2, 3].map(index => media.prepare(request(index)).catch(error => error));
	await flush();
	// The fourth reservation is refused synchronously, before any worker call.
	assert.equal(gates.length, 3, 'only three worker prepares are sent');
	const refused = await requests[3];
	assert.equal(refused.status, 429);
	assert.equal(refused.code, 'RELAY_CAPACITY');
	assert.equal(refused.message, 'All relay playback slots are busy. Stop another stream and try again.');

	for (let index = 0; index < gates.length; index++) gates[index](json(reply('ws-' + index, 'gen' + index)));
	const started = await Promise.all(requests.slice(0, 3));
	assert.deepEqual(started.map(item => item.leaseId).filter(Boolean).length, 3);
	assert.equal(media.leases.size, 3);
	assert.equal(media.status().sessions, 3);
});

test('a failed preparation releases its reserved slot', async () => {
	let calls = 0;
	const media = relay(() => {
		calls++;
		// The first prepare is refused; the lease's cleanup stop then succeeds.
		return Promise.resolve(calls === 1 ? new Response(JSON.stringify({ error: 'refused' }), { status: 502 }) : json(reply('ws-ok', 'ok')));
	}, { maxSessions: 1 });
	await assert.rejects(() => media.prepare(request(0)));
	assert.equal(media.leases.size, 0);
	// A reservation leaked on the failure path would make this second prepare fail.
	const started = await media.prepare(request(1));
	assert.match(started.url, /^\/relay-media\/v1\/s\/ok\//);
	assert.equal(media.leases.size, 1);
});
