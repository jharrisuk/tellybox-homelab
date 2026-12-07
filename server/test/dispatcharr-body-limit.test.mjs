/* One bound for the Dispatcharr /proxy/stats/ document.
 *
 * The status card and the Activity monitor read the same document. When status
 * used 64 KB and Activity 256 KB, a 64-256 KB document left status permanently
 * "too large" while Activity reported normally. Both now share
 * DISPATCHARR_BODY_LIMIT (256 KB, the limit Activity already used).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDispatcharrStatus, DISPATCHARR_BODY_LIMIT } from '../homelab/dispatcharr-status.mjs';
import { createDispatcharrStreams, STREAMS_BODY_LIMIT } from '../homelab/dispatcharr-streams.mjs';

const config = () => ({
	services: {
		dispatcharr: {
			enabled: true, location: 'anotherServer', url: 'http://dispatcharr.test:9191',
			key: 'test-only-key', live: true, vod: true, catchup: true
		}
	}
});

const store = () => ({ get: config });

const document = pad => ({
	live: { channels: 7, count: 7 },
	vod: { vod_connections: 1 },
	catchup: { timeshift_sessions: 0 },
	pad: 'x'.repeat(pad)
});

const respond = value => new Response(JSON.stringify(value), {
	status: 200, headers: { 'content-type': 'application/json' }
});

function directory(t) {
	const dir = mkdtempSync(path.join(tmpdir(), 'tellybox-body-limit-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test('the status card and the Activity monitor export the same body limit', () => {
	assert.equal(DISPATCHARR_BODY_LIMIT, 256 * 1024, 'the shared limit is the 256 KB Activity used');
	assert.equal(STREAMS_BODY_LIMIT, DISPATCHARR_BODY_LIMIT);
});

test('a document between the old 64 KB status limit and the shared limit is read by both', async t => {
	const body = document(96 * 1024);
	const dir = directory(t);
	const fetcher = async () => respond(body);

	const status = createDispatcharrStatus({ store: store(), directory: dir, fetcher });
	const statusValue = await status.get({ refresh: true });
	assert.equal(statusValue.state, 'healthy', 'status no longer reports a valid 96 KB document as too large');
	assert.equal(statusValue.stats.liveChannels, 7);

	const streams = createDispatcharrStreams({ store: store(), fetcher });
	const activity = await streams.get({ refresh: true });
	assert.equal(activity.state, 'ok', 'Activity reads the same document');
	assert.equal(activity.reported.liveChannels, 7);
});

test('a document over the shared limit is still reported as too large by both', async t => {
	const body = document(DISPATCHARR_BODY_LIMIT + 1024);
	const dir = directory(t);
	const fetcher = async () => respond(body);

	const status = createDispatcharrStatus({ store: store(), directory: dir, fetcher });
	const statusValue = await status.get({ refresh: true });
	assert.equal(statusValue.state, 'invalid');
	assert.equal(statusValue.notice, 'Dispatcharr returned an unexpectedly large status response.');

	const streams = createDispatcharrStreams({ store: store(), fetcher });
	const activity = await streams.get({ refresh: true });
	assert.equal(activity.state, 'too-large');
});
