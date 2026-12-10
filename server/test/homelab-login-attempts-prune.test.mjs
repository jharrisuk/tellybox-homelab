/* Expired login attempt buckets were only pruned when that same source address
 * signed in successfully, so one map entry per address was kept for the life of
 * the process. They are now swept on the session clock as well. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pruneExpired } from '../homelab/admin.mjs';

test('expired attempt buckets and sessions are pruned while live entries survive', () => {
	const now = 1_800_000_000_000;
	const attempts = new Map([
		['192.0.2.1', { count: 8, until: now - 1 }],
		['192.0.2.2', { count: 1, until: now + 900000 }]
	]);
	assert.equal(pruneExpired(attempts, now), 1);
	assert.deepEqual([...attempts.keys()], ['192.0.2.2']);
	const sessions = new Map([['expired', now - 1], ['live', now + 3600000]]);
	assert.equal(pruneExpired(sessions, now), 1);
	assert.deepEqual([...sessions.keys()], ['live']);
});

test('the login route sweeps buckets on the session clock, not only after a successful sign-in', () => {
	const source = readFileSync(new URL('../homelab/admin.mjs', import.meta.url), 'utf8');
	assert.match(source, /const sweep\s*=\s*now\s*=>\s*\{\s*pruneExpired\(sessions, now\);\s*pruneExpired\(attempts, now\);\s*\};/);
	const login = source.slice(source.indexOf("app.post('/api/setup/login'"), source.indexOf("app.get('/api/setup/dispatcharr/streams/readonly'"));
	assert.ok(login.length > 200, 'the login route was found');
	assert.match(login, /if\s*\(now - sweptAt > 60000\)\s*\{\s*sweep\(now\);\s*sweptAt = now;\s*\}/);
	assert.match(login, /attempts\.delete\(ip\);\s*sweep\(now\);/);
});
