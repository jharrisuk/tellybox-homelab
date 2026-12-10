/* The relay control boundary is the only place a worker answer becomes client
 * text. A worker error string is untrusted: a refused live channel must reach
 * the app as a fixed, bounded sentence, never as the worker's message with an
 * upstream URL or a credential in it. The redacted category stays on the error
 * for operators and for the play-failure record.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createRelayControlClient } from '../relay-media/control-client.mjs';

const key = generateKeyPairSync('ed25519');
const worker = { controlUrl: 'http://worker.invalid:9191', workerId: 'worker-redaction' };
const SECRET = 'https://10.9.8.7/proxy/ts/stream/aaaaaaaa?api_key=top-secret-value';

function clientWith(responseFactory) {
	const calls = [];
	const client = createRelayControlClient({ worker, mainKey: key, clock: () => 1_700_000_000_000, fetcher: async (url, options) => {
		calls.push({ url: String(url), body: JSON.parse(options.body) });
		return responseFactory();
	} });
	return { client, calls };
}

async function refusal(body, status, mode = 'live') {
	const { client } = clientWith(() => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
	try {
		await client.prepare({ workerId: worker.workerId, mode });
		assert.fail('the worker refusal must reject');
	} catch (error) {
		return error;
	}
}

test('a worker channel refusal becomes a bounded client-safe message with no URL or credential', async () => {
	const error = await refusal({ error: `Dispatcharr could not open ${SECRET}`, code: 'RELAY_PLAYER' }, 502);
	assert.equal(error.message, 'The relay worker could not open this channel. Please try another channel.');
	assert.doesNotMatch(error.message, /https?:|top-secret|10\.9\.8\.7|proxy\/ts/i);
	assert.equal(error.status, 503, 'a worker 502 is projected to 503 as before');
	assert.equal(error.code, 'RELAY_PLAYER', 'a bounded machine code may be preserved for the app');
	assert.equal(error.workerCategory, 'channel', 'operators get a redacted category');
	assert.equal(error.workerCode, 'RELAY_PLAYER');
});

test('a VOD preparation failure keeps the source sentence instead of calling it a channel', async () => {
	const error = await refusal({ error: `The provider rejected ${SECRET}`, code: 'RELAY_PREPARE' }, 502, 'vod');
	assert.equal(error.message, 'The relay worker could not prepare this title. Please try again.');
	assert.equal(error.workerCategory, 'source');
	assert.doesNotMatch(error.message, /https?:|top-secret|proxy\/ts/i);

	// The worker's own VOD encoder codes (the ones failover already switches on)
	// are classified as a source failure and stay bounded.
	const encoder = await refusal({ error: `encoder failed on ${SECRET}`, code: 'VOD_ENCODER_INPUT_OPEN' }, 502, 'vod');
	assert.equal(encoder.message, 'The relay worker could not prepare this title. Please try again.');
	assert.equal(encoder.workerCategory, 'source');
	assert.equal(encoder.code, 'VOD_ENCODER_INPUT_OPEN');
	assert.doesNotMatch(encoder.message, /https?:|top-secret/i);
});

test('capacity, auth and worker-unavailability refusals stay distinct and client-safe', async () => {
	const capacity = await refusal({ error: `All slots busy at ${SECRET}`, code: 'RELAY_CAPACITY' }, 429);
	assert.equal(capacity.status, 429);
	assert.equal(capacity.message, 'All relay playback slots are busy. Stop another stream and try again.');
	assert.equal(capacity.workerCategory, 'capacity');
	assert.doesNotMatch(capacity.message, /https?:|top-secret/i);

	const auth = await refusal({ error: `Worker key rejected for ${SECRET}`, code: 'RELAY_WORKER_AUTH' }, 401);
	assert.equal(auth.status, 503);
	assert.equal(auth.message, 'The relay worker refused this playback request.');
	assert.equal(auth.workerCategory, 'auth');
	assert.doesNotMatch(auth.message, /https?:|top-secret|api_key/i);

	const unavailable = await refusal({ error: `Main control stale ${SECRET}`, code: 'RELAY_CONTROL_STALE' }, 503);
	assert.equal(unavailable.status, 503);
	assert.equal(unavailable.message, 'The relay worker is not ready for playback. Relay playback is unavailable; main media was not used.');
	assert.equal(unavailable.workerCategory, 'unavailable');
	assert.doesNotMatch(unavailable.message, /https?:|top-secret/i);
});

test('an unreachable worker never echoes the address and is classified as unavailable', async () => {
	const client = createRelayControlClient({ worker, mainKey: key, fetcher: async () => { throw Object.assign(Error(`connect ECONNREFUSED ${SECRET}`), { name: 'TypeError' }); } });
	await assert.rejects(client.prepare({ workerId: worker.workerId, mode: 'live' }), error => {
		assert.equal(error.message, 'The relay worker is unreachable. Relay playback is unavailable; main media was not used.');
		assert.equal(error.status, 503);
		assert.equal(error.code, 'RELAY_WORKER_UNREACHABLE');
		assert.equal(error.workerCategory, 'unavailable');
		assert.doesNotMatch(String(error.message), /https?:|top-secret|ECONNREFUSED/i);
		return true;
	});
});

test('an invalid worker body and an unbounded worker code are replaced, not echoed', async () => {
	const { client } = clientWith(() => new Response(`<html>${SECRET}</html>`, { status: 200 }));
	await assert.rejects(client.prepare({ workerId: worker.workerId, mode: 'live' }), error => {
		assert.equal(error.message, 'The relay worker returned an invalid response.');
		assert.equal(error.status, 502);
		assert.equal(error.workerCategory, 'unavailable');
		return true;
	});

	const odd = await refusal({ error: SECRET, code: `<script>${SECRET}</script>` }, 503);
	assert.equal(odd.message, 'The relay worker is not ready for playback. Relay playback is unavailable; main media was not used.');
	assert.match(odd.code, /^[A-Z][A-Z0-9_]{1,63}$/);
	assert.equal(odd.workerCode, 'UNKNOWN');
	assert.doesNotMatch(`${odd.message} ${odd.code}`, /https?:|script|top-secret/i);
});

test('a compatibility refusal keeps its one-shot code and safe sentence', async () => {
	const error = await refusal({ error: `Needs compatibility at ${SECRET}`, code: 'VOD_COMPATIBILITY_REQUIRED' }, 409, 'vod');
	assert.equal(error.status, 409);
	assert.equal(error.code, 'VOD_COMPATIBILITY_REQUIRED');
	assert.equal(error.message, 'This title needs compatibility playback.');
	assert.equal(error.workerCategory, 'compatibility');
	assert.doesNotMatch(error.message, /https?:|top-secret/i);
});
