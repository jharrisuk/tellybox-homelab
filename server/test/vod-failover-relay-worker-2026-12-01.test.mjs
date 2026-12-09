import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldFailoverVod } from '../vod-library.mjs';

// Fix 5: a dead relay worker is not a provider failure. It must surface at once
// instead of walking every candidate and paying the prepare timeout each time.

const workerDown = () => Object.assign(Error('The relay worker is unreachable. Relay playback is unavailable; main media was not used.'),
	{ status: 503, code: 'RELAY_WORKER_UNREACHABLE' });

// Mirrors the ordered-candidate loop in server.mjs prepareVod(): advance only
// when shouldFailoverVod() allows it.
function attemptAll(sources, attempt) {
	let attempts = 0;
	for (let index = 0; index < sources.length; index++) {
		attempts++;
		try {
			return { attempts, value: attempt(index) };
		} catch (error) {
			if (index === sources.length - 1 || !shouldFailoverVod(error)) return { attempts, error };
		}
	}
	return { attempts };
}

test('a dead relay worker fails fast instead of advancing provider candidates', () => {
	assert.equal(shouldFailoverVod(workerDown()), false);
	const result = attemptAll([0, 1, 2, 3], () => { throw workerDown(); });
	assert.equal(result.attempts, 1, 'exactly one candidate was attempted');
	assert.equal(result.error.code, 'RELAY_WORKER_UNREACHABLE');
	assert.equal(result.error.status, 503);
});

test('a normal provider 5xx still advances to the next candidate', () => {
	const provider = () => Object.assign(Error('The provider refused the stream.'), { status: 502 });
	assert.equal(shouldFailoverVod(provider()), true);
	const result = attemptAll([0, 1, 2], () => { throw provider(); });
	assert.equal(result.attempts, 3, 'every provider candidate is still tried');
	assert.equal(result.error.status, 502);
	// A later candidate can still play.
	const recovered = attemptAll([0, 1], index => { if (index === 0) throw provider(); return 'played'; });
	assert.deepEqual(recovered, { attempts: 2, value: 'played' });
});

test('the existing no-failover codes keep their behaviour', () => {
	for (const code of ['VOD_COMPATIBILITY_REQUIRED', 'RELAY_CLIENT_UNSUPPORTED', 'VOD_CLIENT_UNSUPPORTED', 'VOD_USER_CANCELLED', 'ABORT_ERR'])
		assert.equal(shouldFailoverVod({ status: 503, code }), false, code);
	assert.equal(shouldFailoverVod({ status: 409, code: 'RELAY_WORKER_REFUSED' }), false);
	assert.equal(shouldFailoverVod({ status: 500, code: 'VOD_PRODUCER_STALL' }), true);
});
