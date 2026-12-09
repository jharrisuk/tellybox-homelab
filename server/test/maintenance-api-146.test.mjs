/* Release 146: the real /api/maintenance routes, at the installAuth boundary.
 *
 * Unit tests prove the state machine; this proves the shipped server.mjs wires
 * it to an unauthenticated no-store GET and an owner-admin, same-origin,
 * JSON-only POST. Everything is offline and uses a temporary auth directory. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const MINUTE = 60000;
const DEFAULT_MESSAGE = 'Tellybox is down for maintenance. It will be back shortly.';

async function listen(handler) {
	const server = http.createServer(handler);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server;
}

test('maintenance API: public shape, admin write, bounds, CSRF and scope', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-maintenance-api-'));
	const dead = await listen((req, res) => { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{}'); });
	const local = await listen(() => {});
	const remote = await listen(() => {});
	t.after(() => {
		local.closeAllConnections?.(); remote.closeAllConnections?.(); dead.closeAllConnections?.();
		local.close(); remote.close(); dead.close();
		rmSync(directory, { recursive: true, force: true });
	});
	Object.assign(process.env, {
		NODE_ENV: 'test', AUTH_DIR: directory, DATA_DIR: directory, CATALOGUE_CACHE_DIR: directory,
		HOST_HEALTH_PATH: path.join(directory, 'host-health.json'),
		JELLYFIN_URL: 'http://127.0.0.1:' + dead.address().port,
		DISPATCHARR_URL: 'http://127.0.0.1:' + dead.address().port,
		PORT: String(local.address().port),
		LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8',
		PUBLIC_ORIGIN: 'https://remote.test'
	});
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'fixture', token: 'fixture-only' }));
	writeFileSync(path.join(directory, 'apps.json'), JSON.stringify({}));
	writeFileSync(path.join(directory, 'account-limits.json'), JSON.stringify({ accounts: {} }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'fixture-only' }));
	writeFileSync(path.join(directory, 'capabilities.json'), JSON.stringify({
		jellyfin: true, library: true, live: true, nonstop: false, vod: false, recordings: false,
		catchup: false, discover: false, comingSoon: false, introdb: false, subtitles: false
	}));
	const { app } = await import('../server.mjs');
	local.on('request', app);
	remote.on('request', app);
	const localBase = 'http://127.0.0.1:' + local.address().port;
	const remoteBase = 'http://127.0.0.1:' + remote.address().port;
	const call = (base, route, { method = 'GET', body, origin = base, contentType = true, headers = {} } = {}) => fetch(base + route, {
		method, redirect: 'manual',
		headers: {
			...headers,
			...(body === undefined ? {} : { ...(contentType ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}) })
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	});

	// Unauthenticated GET: the exact seven-field shape and no-store.
	const publicRead = await call(remoteBase, '/api/maintenance');
	assert.equal(publicRead.status, 200);
	assert.equal(publicRead.headers.get('cache-control'), 'no-store');
	const publicBody = await publicRead.json();
	assert.deepEqual(Object.keys(publicBody).sort(), ['active', 'applies', 'enabled', 'message', 'remainingMs', 'scope', 'startsAt', 'updatedAt']);
	assert.deepEqual(publicBody, {
		enabled: false, active: false, scope: 'both', startsAt: 0, remainingMs: 0,
		message: DEFAULT_MESSAGE, updatedAt: 0, applies: true
	});

	// Authentication and CSRF guards precede any write.
	const anonymous = await call(remoteBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'both' } });
	assert.ok([401, 403].includes(anonymous.status), 'a remote anonymous caller cannot write: ' + anonymous.status);
	await anonymous.text();
	const enrolled = await call(localBase, '/api/apps/enroll', { method: 'POST', body: { name: 'Maintenance fixture viewer' } });
	assert.ok([200, 201].includes(enrolled.status));
	const viewer = await enrolled.json();
	assert.equal(viewer.role, 'viewer');
	const denied = await call(remoteBase, '/api/maintenance', {
		method: 'POST', body: { enabled: true, scope: 'both' }, headers: { Authorization: 'Bearer ' + viewer.token }
	});
	assert.equal(denied.status, 403, 'a non-admin viewer cannot write');
	await denied.text();
	assert.equal((await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'both' }, origin: '' })).status, 403, 'a write without Origin is refused');
	assert.equal((await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'both' }, contentType: false })).status, 403, 'a non-JSON write is refused');

	// Validation: scope, past start and the seven-day bound.
	assert.equal((await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'everyone' } })).status, 400);
	assert.equal((await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'both', startsAt: Date.now() - MINUTE } })).status, 400);
	assert.equal((await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'both', startsAt: Date.now() + 8 * 24 * 60 * MINUTE } })).status, 400);
	assert.equal((await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'both', message: 'x'.repeat(301) } })).status, 400);

	// A scheduled warning: enabled now, active only later, with a live countdown.
	const startsAt = Date.now() + 10 * MINUTE;
	const scheduled = await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'remote', startsAt, message: 'Back at 3pm.' } });
	assert.equal(scheduled.status, 200);
	const warning = await scheduled.json();
	assert.equal(warning.enabled, true);
	assert.equal(warning.active, false);
	assert.equal(warning.scope, 'remote');
	assert.equal(warning.startsAt, startsAt);
	assert.equal(warning.message, 'Back at 3pm.');
	assert.equal(warning.applies, false, 'the local writer is outside a remote-only window');
	assert.ok(warning.remainingMs > 9 * MINUTE && warning.remainingMs <= 10 * MINUTE, 'remainingMs counts down: ' + warning.remainingMs);
	assert.equal((await (await call(remoteBase, '/api/maintenance')).json()).active, false, 'a warning never refuses requests');
	assert.equal((await (await call(remoteBase, '/api/maintenance')).json()).applies, true, 'a remote reader is inside a remote-only window');
	assert.equal((await (await call(localBase, '/api/maintenance')).json()).applies, false, 'a local reader is outside a remote-only window');

	// `applies` answers for this caller with the gate's own classifier, for
	// every scope and from both entry points.
	for (const scope of ['local', 'remote', 'both']) {
		const write = await call(localBase, '/api/maintenance', {
			method: 'POST', body: { enabled: true, scope, startsAt: Date.now() + 5 * MINUTE }
		});
		assert.equal(write.status, 200, 'scope ' + scope + ' is accepted');
		const written = await write.json();
		assert.equal(written.applies, scope !== 'remote', 'local writer, scope ' + scope);
		const localRead = await (await call(localBase, '/api/maintenance')).json();
		const remoteRead = await (await call(remoteBase, '/api/maintenance')).json();
		assert.equal(localRead.applies, scope !== 'remote', 'local reader, scope ' + scope);
		assert.equal(remoteRead.applies, scope !== 'local', 'remote reader, scope ' + scope);
	}

	// Turning it off clears the schedule but keeps the scope.
	const off = await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: false, scope: 'remote' } });
	assert.equal(off.status, 200);
	const cleared = await off.json();
	assert.equal(cleared.enabled, false);
	assert.equal(cleared.active, false);
	assert.equal(cleared.startsAt, 0);
	assert.equal(cleared.scope, 'remote');

	// An immediate activation is active at once.
	const immediate = await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: true, scope: 'local', startsAt: 0 } });
	assert.equal(immediate.status, 200);
	assert.equal((await immediate.json()).active, true);
	await call(localBase, '/api/maintenance', { method: 'POST', body: { enabled: false, scope: 'both' } });
});
