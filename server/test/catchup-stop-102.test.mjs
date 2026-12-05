import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCatchupPlayer } from '../catchup-player.mjs';
import { createDirectSessionCleanup } from '../direct-session.mjs';

// A direct catch-up session (the non-relay catchupPlayer path) must tear down
// exactly like a live/direct session: onStopped finalizes the session so the
// screens map, limits and activity record are released whether the client stops
// it or the player's own idle watchdog ends the encoder.

const base = Date.parse('2026-10-30T12:00:00Z');
const channel = { id: '01234567-0123-0123-0123-012345678901' };
const item = { StartDate: new Date(base).toISOString(), EndDate: new Date(base + 600000).toISOString() };
const now = base + 700000; // the programme has fully aired
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

function harness(id) {
	const session = { id, position: 12 };
	const sessions = new Map([[id, session]]);
	const counts = { release: 0, end: 0, delete: 0, update: 0, clear: 0 };
	const updates = [];
	const cleanup = createDirectSessionCleanup({
		sessions,
		sessionLimits: { release: () => { counts.release++; } },
		accountLimits: { end: () => { counts.end++; } },
		activity: { update: (sessionId, values) => { counts.update++; updates.push({ id: sessionId, values }); } },
		pausedPlayback: { clear: () => { counts.clear++; } }
	});
	const deleteSession = sessions.delete.bind(sessions);
	sessions.delete = key => { counts.delete++; return deleteSession(key); };
	return { session, sessions, cleanup, counts, updates };
}

test('a client stop finalizes a direct catch-up session exactly once', async () => {
	const { session, sessions, cleanup, counts, updates } = harness('c'.repeat(36));
	let stoppedCount = 0;
	const service = createCatchupPlayer({ clock: () => now, openArchive: async () => ({ open: async () => new Response(''), stop: async () => {} }) });
	const started = await service.start(channel, item, 0, { onStopped: () => { stoppedCount++; cleanup.finalize(session); } });

	await started.stop();
	await started.stop();

	assert.equal(stoppedCount, 1, 'onStopped fires exactly once');
	assert.deepEqual(counts, { release: 1, end: 1, delete: 1, update: 1, clear: 1 }, 'each teardown step runs once');
	assert.equal(sessions.has(session.id), false, 'the session is removed from the sessions map');
	assert.deepEqual(updates, [{ id: session.id, values: { state: 'ended', position: 12 } }], 'activity is marked ended');
	assert.equal(cleanup.finalized(session), true);
});

test('the idle watchdog self-stop finalizes a catch-up session', { timeout: 40000 }, async () => {
	const { session, sessions, cleanup, counts } = harness('e'.repeat(36));
	let time = now;
	let stoppedCount = 0;
	const service = createCatchupPlayer({ clock: () => time, openArchive: async () => ({ open: async () => new Response(''), stop: async () => {} }) });
	const started = await service.start(channel, item, 0, { onStopped: () => { stoppedCount++; cleanup.finalize(session); } });
	time = now + 130000;
	await new Promise(resolve => setTimeout(resolve, 16000));
	assert.equal(stoppedCount, 1, 'the watchdog fires onStopped once');
	assert.deepEqual(counts, { release: 1, end: 1, delete: 1, update: 1, clear: 1 });
	assert.equal(sessions.has(session.id), false);
	await started.stop();
	assert.equal(stoppedCount, 1, 'a later client stop is idempotent');
});

test('a stop before any read still finalizes and stays idempotent', async () => {
	const { session, sessions, cleanup, counts } = harness('d'.repeat(36));
	let stoppedCount = 0;
	const service = createCatchupPlayer({ clock: () => now, openArchive: async () => { throw Error('never opened'); } });
	const started = await service.start(channel, item, 0, { onStopped: () => { stoppedCount++; cleanup.finalize(session); } });

	await started.stop();
	await started.stop();

	assert.equal(stoppedCount, 1);
	assert.deepEqual(counts, { release: 1, end: 1, delete: 1, update: 1, clear: 1 });
	assert.equal(sessions.has(session.id), false);
});

test('stopping a direct catch-up session aborts the encoder controller', { skip: !ffmpeg, timeout: 60000 }, async () => {
	const sample = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=25',
		'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-c:v', 'libx264', '-preset', 'ultrafast',
		'-threads', '2', '-g', '100', '-c:a', 'aac', '-t', '30', '-f', 'mpegts', 'pipe:1'],
		{ maxBuffer: 64 * 1024 * 1024, timeout: 30000 });
	assert.equal(sample.status, 0, String(sample.stderr));
	let openSignal = null;
	const service = createCatchupPlayer({ paceInput: false, clock: () => now, openArchive: async () => ({
		open: async signal => { openSignal = signal; return new Response(sample.stdout); }, stop: async () => {}
	}) });
	const started = await service.start(channel, item);
	try {
		const bytes = await started.read('segment000000000.ts');
		assert.ok(bytes.length > 100, 'the first segment must encode');
		assert.ok(openSignal, 'the encode opened the provider with an abort signal');
		assert.equal(openSignal.aborted, false, 'the encoder controller is live before stop');
	} finally {
		await started.stop();
	}
	assert.equal(openSignal.aborted, true, 'stopping aborts the encoder controller');
});
