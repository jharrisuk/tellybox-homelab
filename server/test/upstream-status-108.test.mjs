/*
 * Release 108: the app has to know what the box can actually reach before it
 * offers Live TV, 24/7 or streamed VOD. This is the pure decision; the routes
 * only call it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

import { createUpstreamStatus } from '../upstream-status.mjs';
import { installAuth } from '../auth.mjs';
import { createActivity } from '../activity.mjs';

const home = active => ({ enabled: true, status: () => ({ enabled: true, active }) });
const dispatch = (over = {}) => ({ status: () => ({ connected: true, needsReconnect: false, ...over }) });

test('the internet flag follows the existing home-IP probe and never invents an outage', () => {
	const now = () => 1234;
	assert.equal(createUpstreamStatus({ homeNetwork: home(true), dispatcharr: dispatch(), isLive: () => true, now })().internet, true);
	assert.equal(createUpstreamStatus({ homeNetwork: home(false), dispatcharr: dispatch(), isLive: () => true, now })().internet, false);
	// Discovery disabled: no evidence either way, so do not hide anything.
	assert.equal(createUpstreamStatus({ homeNetwork: { enabled: false, status: () => ({ enabled: false, active: false }) }, now })().internet, true);
	assert.equal(createUpstreamStatus({ now })().internet, true);
	assert.equal(createUpstreamStatus({ homeNetwork: home(true), now })().checkedAt, 1234);
});

test('live is only usable when Dispatcharr is configured and not waiting on a reconnect', () => {
	assert.equal(createUpstreamStatus({ dispatcharr: dispatch(), isLive: () => true })().dispatcharr, true);
	assert.equal(createUpstreamStatus({ dispatcharr: dispatch({ needsReconnect: true }), isLive: () => true })().dispatcharr, false);
	assert.equal(createUpstreamStatus({ dispatcharr: dispatch({ connected: false }), isLive: () => true })().dispatcharr, false);
	// No live feature: false without even asking Dispatcharr.
	let asked = false;
	const spy = { status: () => { asked = true; return { connected: true, needsReconnect: false }; } };
	assert.equal(createUpstreamStatus({ dispatcharr: spy, isLive: () => false })().dispatcharr, false);
	assert.equal(asked, false);
	// A Dispatcharr that throws must not take the status route down.
	assert.equal(createUpstreamStatus({ dispatcharr: { status: () => { throw new Error('boom'); } }, isLive: () => true })().dispatcharr, false);
});

test('capabilities reports the same upstream object the status route will', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-upstream-108-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const app = express();
	app.use(express.json());
	const local = http.createServer(app);
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	t.after(() => { local.closeAllConnections(); local.close(); });
	const upstream = createUpstreamStatus({ homeNetwork: home(false), dispatcharr: dispatch(), isLive: () => true, now: () => 99 });
	installAuth(app, {
		directory,
		publicDirectory: path.resolve('public'),
		localPort: local.address().port,
		localHosts: ['127.0.0.1'],
		localNetworks: ['127.0.0.0/8'],
		audit: createActivity(directory),
		installationCapabilities: { library: true, live: true },
		upstreamStatus: upstream
	});
	const response = await fetch(`http://127.0.0.1:${local.address().port}/api/capabilities`);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body.upstream, { internet: false, dispatcharr: true, checkedAt: 99 });
	assert.equal(body.live, true, 'the feature list is unchanged');
});

test('without the option the capabilities shape is untouched, so old clients see no new key', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-upstream-108-none-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const app = express();
	app.use(express.json());
	const local = http.createServer(app);
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	t.after(() => { local.closeAllConnections(); local.close(); });
	installAuth(app, {
		directory,
		publicDirectory: path.resolve('public'),
		localPort: local.address().port,
		localHosts: ['127.0.0.1'],
		localNetworks: ['127.0.0.0/8'],
		audit: createActivity(directory),
		installationCapabilities: { library: true, live: false }
	});
	const response = await fetch(`http://127.0.0.1:${local.address().port}/api/capabilities`);
	const body = await response.json();
	assert.equal(Object.hasOwn(body, 'upstream'), false);
});
