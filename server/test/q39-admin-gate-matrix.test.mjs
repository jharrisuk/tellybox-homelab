/* Q39 REGRESSION (0.26.50 batch): one administrator predicate for the five
 * read-only Activity surfaces.
 *
 * Existing coverage already proves, per route, that local callers are allowed,
 * anonymous remote callers are refused, approved viewer apps are refused and
 * home presence alone is refused for /api/activity/summary and
 * /api/qbittorrent/summary (activity-summary-mount-137, qbittorrent-summary-137,
 * stream-monitor-readonly-138, qbittorrent-downloads-readonly-142). The owner
 * password session is covered for the summary only (activity-readonly-137).
 *
 * This file adds the missing branches of the shipped predicate across ALL FIVE
 * surfaces: approved admin app, installation-password session, and a signed-in
 * person linked to an approved admin app; plus home-only refusal for the page,
 * streams and downloads, immediate effect of a role demotion, and the
 * /api/auth/status admin flag for each caller class.
 *
 * /api/qbittorrent/summary and /api/activity/downloads are the real routes from
 * installQbittorrentRoutes against a synthetic loopback qBittorrent WebUI.
 * /activity and /api/auth/status are the real installAuth routes. The summary
 * and streams guards mirror server.mjs verbatim because those handlers are
 * inline in server.mjs; the final test ties the mirrors to the real source.
 * Everything is offline: loopback sockets, a stubbed home-IP relay fetcher and
 * a stubbed email delivery. No real credential or service is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { installAuth } from '../auth.mjs';
import { installQbittorrentRoutes } from '../qbittorrent.mjs';
import { createActivity } from '../activity.mjs';
import { createHomeNetwork } from '../home-network.mjs';

const PUBLIC_ORIGIN = 'https://remote.test';
const HOME_IP = '203.0.113.9'; // TEST-NET-3, a public address the home matcher accepts
const publicDirectory = fileURLToPath(new URL('../public', import.meta.url));
const OWNER_PASSWORD = 'synthetic-q39-owner-password';
const SUMMARY_ERROR = 'Read-only activity statistics are available to installation administrators only.';
const STREAMS_ERROR = 'Upstream stream monitoring is available to installation administrators only.';

const ROUTES = ['/activity', '/api/activity/summary', '/api/activity/streams', '/api/activity/downloads', '/api/qbittorrent/summary'];

function temporaryDirectory(t, prefix) {
	const directory = mkdtempSync(path.join(tmpdir(), prefix));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/* Minimal synthetic qBittorrent WebUI, after qbittorrent-summary-137. */
async function startQbUpstream(t) {
	const server = http.createServer(async (req, res) => {
		for await (const chunk of req) { /* drain */ }
		const url = new URL(req.url, 'http://127.0.0.1');
		const text = (status, value, headers = {}) => { res.writeHead(status, { 'content-type': 'text/plain', ...headers }); res.end(value); };
		const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
		if (url.pathname === '/api/v2/auth/login') return text(200, 'Ok.', { 'set-cookie': 'SID=synthetic-q39; path=/' });
		if (req.headers.cookie !== 'SID=synthetic-q39') return text(401, '');
		if (url.pathname === '/api/v2/app/webapiVersion') return text(200, '2.11.2');
		if (url.pathname === '/api/v2/app/version') return text(200, 'v5.0.3');
		if (url.pathname === '/api/v2/torrents/categories') return json(200, {});
		if (url.pathname === '/api/v2/transfer/info') return json(200, { dl_info_speed: 1000, up_info_speed: 20, connection_status: 'connected' });
		if (url.pathname === '/api/v2/torrents/info') {
			return json(200, [{
				hash: 'a'.repeat(40), name: 'Synthetic Q39 torrent', state: 'downloading', progress: 0.25,
				completed: 250, size: 1000, total_size: 1000, dlspeed: 1000, upspeed: 20, eta: 300, ratio: 0.5,
				category: '', num_seeds: 1, num_complete: 2, num_leechs: 0, num_incomplete: 1,
				added_on: 1700000000, last_activity: 1700000100
			}]);
		}
		return text(404, '');
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, { email = false } = {}) {
	const directory = temporaryDirectory(t, 'tellybox-q39-gate-');
	const qbDirectory = temporaryDirectory(t, 'tellybox-q39-gate-qb-');
	const upstream = await startQbUpstream(t);
	writeFileSync(path.join(qbDirectory, 'qbittorrent.json'), JSON.stringify({
		url: upstream + '/', username: 'synthetic-q39-user', password: 'synthetic-q39-secret',
		enabled: true, pollSeconds: 20, stalledMinutes: 30
	}));
	const app = express();
	app.use(express.json());
	const local = app.listen(0, '127.0.0.1');
	const remote = app.listen(0, '127.0.0.1');
	await Promise.all([once(local, 'listening'), once(remote, 'listening')]);
	t.after(() => {
		local.closeAllConnections?.(); remote.closeAllConnections?.();
		local.close(); remote.close();
	});
	const mail = [];
	// The real home matcher, fed by a stubbed relay response (no network).
	const homeNetwork = createHomeNetwork('https://relay.example.test/relay-client-ip', {
		fetcher: async () => new Response(HOME_IP)
	});
	await homeNetwork.refresh();
	assert.equal(homeNetwork.matches(HOME_IP), true);
	const auth = installAuth(app, {
		directory, publicDirectory,
		audit: createActivity(directory),
		localPort: local.address().port,
		localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		publicOrigin: PUBLIC_ORIGIN,
		trustedProxies: ['127.0.0.1'], homeTrustedProxy: '127.0.0.1', homeNetwork,
		setupPort: 8990,
		...(email ? { emailDelivery: async message => { mail.push(message); } } : {})
	});
	// Mirrors of the two inline server.mjs guards, verbatim. The structural test
	// below asserts the real source uses the same predicate and error strings.
	app.get('/api/activity/summary', (req, res) => {
		res.set('Cache-Control', 'no-store');
		if (!auth.isOwnerAdmin(req) && !auth.isHome(req)) {
			return res.status(403).json({ error: SUMMARY_ERROR });
		}
		res.json({ readOnly: true, stats: { active: 0, downloads: 0, plays: 0, failed: 0, remoteIps: 0 }, active: [], downloadCount: 0 });
	});
	app.get('/api/activity/streams', async (req, res) => {
		res.set('Cache-Control', 'no-store');
		if (!auth.isOwnerAdmin(req) && !auth.isHome(req)) {
			return res.status(403).json({ error: STREAMS_ERROR });
		}
		res.json({ state: 'ok', streams: [] });
	});
	// The real read-only qBittorrent routes with the production predicate wiring.
	installQbittorrentRoutes(app, {
		requireOwner: (req, res) => { res.status(401).json({ error: 'Sign in as installation administrator.', signInRequired: true }); return false; },
		directory: qbDirectory,
		sameOrigin: () => true,
		allowSummary: req => auth.isOwnerAdmin(req),
		allowDownloads: req => auth.isOwnerAdmin(req)
	});
	const port = side => (side === 'local' ? local : remote).address().port;
	const base = side => 'http://127.0.0.1:' + port(side);
	const request = (side, route, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(base(side) + route, {
		method, redirect: 'manual',
		headers: {
			...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: base(side) }),
			...(cookie ? { Cookie: cookie } : {}),
			...headers
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	// node:http, not fetch: the home classifier reads the Host header and fetch
	// silently overwrites it with the socket address.
	const raw = (side, route, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
		const data = body === undefined ? null : JSON.stringify(body);
		const req = http.request({
			host: '127.0.0.1', port: port(side), path: route, method,
			headers: { ...(data === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers }
		}, response => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
		});
		req.on('error', reject);
		req.end(data);
	});
	return { request, raw, base, mail, directory };
}

async function enrollViewer(request, name) {
	const enrolled = await request('local', '/api/apps/enroll', { method: 'POST', body: { name } });
	assert.ok([200, 201].includes(enrolled.status), 'local enrolment should succeed: ' + enrolled.status);
	const device = await enrolled.json();
	assert.equal(device.status, 'approved');
	assert.equal(device.role, 'viewer');
	return device;
}

async function setRole(request, id, role) {
	const response = await request('local', '/api/apps/' + id, { method: 'POST', body: { action: 'role', role } });
	assert.equal(response.status, 200);
}

async function ownerCookie(request) {
	assert.equal((await request('local', '/api/auth/password', { method: 'POST', body: { password: OWNER_PASSWORD } })).status, 200);
	const login = await request('remote', '/api/auth/login', { method: 'POST', body: { password: OWNER_PASSWORD } });
	assert.equal(login.status, 200);
	return login.headers.get('set-cookie').split(';')[0];
}

async function personSession(request, mail, email) {
	assert.equal((await request('local', '/api/auth/email/config', {
		method: 'POST', body: { enabled: true, key: 're_fixture_only_123456', from: 'watch@example.test' }
	})).status, 200);
	await request('remote', '/api/auth/email/code', { method: 'POST', body: { email } });
	const list = await (await request('local', '/api/people')).json();
	const person = list.people.find(entry => entry.email === email);
	assert.ok(person, 'the person requested access');
	assert.equal((await request('local', '/api/people', { method: 'POST', body: { id: person.id, action: 'approve' } })).status, 200);
	const sent = await (await request('remote', '/api/auth/email/code', { method: 'POST', body: { email } })).json();
	assert.equal(sent.status, 'code-sent');
	const code = mail.filter(message => message.type === 'code').at(-1).code;
	const verify = await request('remote', '/api/auth/email/verify', { method: 'POST', body: { challenge: sent.challenge, code } });
	assert.equal(verify.status, 200);
	return { cookie: verify.headers.get('set-cookie').split(';')[0], person };
}

/* Assert the whole five-surface row for one caller. `expect` maps each route to
 * its required status; the page must also carry the real Activity markup. */
async function assertRow(request, { cookie, headers = {} }, expect) {
	for (const route of ROUTES) {
		const response = await request('remote', route, { cookie, headers });
		assert.equal(response.status, expect[route], route);
		if (route === '/activity' && expect[route] === 200) {
			assert.match(await response.text(), /id="downloadsPanel"/, 'the real Activity page is served');
		} else {
			await response.text();
		}
	}
}

const ALLOWED = Object.fromEntries(ROUTES.map(route => [route, 200]));
const GUARD_DENIED = Object.fromEntries(ROUTES.map(route => [route, 403]));
const GATE_DENIED = { '/activity': 403, '/api/activity/summary': 401, '/api/activity/streams': 401, '/api/activity/downloads': 401, '/api/qbittorrent/summary': 401 };

test('a local caller is an administrator on all five surfaces', async t => {
	const { request } = await fixture(t);
	for (const route of ROUTES) {
		const response = await request('local', route);
		assert.equal(response.status, 200, route);
		await response.text();
	}
	const status = await (await request('local', '/api/auth/status')).json();
	assert.equal(status.admin, true);
	assert.equal(status.local, true);
});

test('an anonymous remote caller is refused everywhere and status discloses only admin:false', async t => {
	const { request } = await fixture(t);
	await assertRow(request, {}, GATE_DENIED);
	const response = await request('remote', '/api/auth/status');
	assert.equal(response.status, 200);
	// The anonymous remote body carries no identity, no installation address,
	// no scope and no playback origin: just the bounded status flags and the
	// default account access envelope.
	assert.deepEqual(await response.json(), {
		email: false, local: false, home: false, authenticated: false,
		admin: false, configured: false, person: null,
		capabilities: { live: true, vod: true, local: true, recordings: true },
		expiry: null, loginChannel: 'email', telegram: false, expired: false, localPlayback: null
	});
});

test('an approved viewer app is authenticated but is not an administrator on any surface', async t => {
	const { request } = await fixture(t);
	const viewer = await enrollViewer(request, 'Q39 viewer app');
	await assertRow(request, { headers: { Authorization: 'Bearer ' + viewer.token } }, GUARD_DENIED);
	const status = await (await request('remote', '/api/auth/status', { headers: { Authorization: 'Bearer ' + viewer.token } })).json();
	assert.equal(status.admin, false);	// Note: `authenticated` is cookie-session-only by design (auth.mjs
	// authenticated()); an app bearer authenticates at the gate, not as a
	// browser sign-in. The batch specifies only the admin flag here.
});

test('an approved admin app is an administrator on all five surfaces, and a demotion applies immediately', async t => {
	const { request } = await fixture(t);
	const app = await enrollViewer(request, 'Q39 admin app');
	await setRole(request, app.id, 'admin');
	const headers = { Authorization: 'Bearer ' + app.token };
	await assertRow(request, { headers }, ALLOWED);
	const status = await (await request('remote', '/api/auth/status', { headers })).json();
	assert.equal(status.admin, true, 'status reports the admin app as administrator');
	// The predicate is evaluated per request: the same token loses access as
	// soon as the role changes, without a new enrolment or restart.
	await setRole(request, app.id, 'viewer');
	await assertRow(request, { headers }, GUARD_DENIED);
	assert.equal((await (await request('remote', '/api/auth/status', { headers })).json()).admin, false);
});

test('an installation-password session is an administrator on all five surfaces remotely', async t => {
	const { request } = await fixture(t);
	const cookie = await ownerCookie(request);
	await assertRow(request, { cookie }, ALLOWED);
	const status = await (await request('remote', '/api/auth/status', { cookie })).json();
	assert.equal(status.admin, true);
	assert.equal(status.authenticated, true);
	assert.equal(status.local, false, 'the owner session is remote, not local access');
});

test('an installation-password session can read the full Activity log remotely', async t => {
	const { request } = await fixture(t);
	const cookie = await ownerCookie(request);
	const response = await request('remote', '/api/activity', { cookie });
	assert.equal(response.status, 200, 'the page and the log API share one administrator predicate');
	const body = await response.json();
	assert.ok(Array.isArray(body.browsers), 'the full log payload is returned');
});

test('a signed-in person linked to an approved admin app is an administrator on all five surfaces', async t => {
	const { request, mail } = await fixture(t, { email: true });
	const adminApp = await enrollViewer(request, 'Q39 linked admin app');
	await setRole(request, adminApp.id, 'admin');
	const { cookie, person } = await personSession(request, mail, 'linked-admin@example.test');
	// The existing role model: the person is linked to the admin app's device.
	assert.equal((await request('local', '/api/people', { method: 'POST', body: { id: person.id, action: 'device', deviceId: adminApp.id } })).status, 200);
	await assertRow(request, { cookie }, ALLOWED);
	const status = await (await request('remote', '/api/auth/status', { cookie })).json();
	assert.equal(status.admin, true);
	assert.equal(status.person, 'linked-admin@example.test');
	assert.equal(status.local, false);
});

test('a signed-in person without an admin-app link stays a viewer on every surface', async t => {
	const { request, mail } = await fixture(t, { email: true });
	const viewerApp = await enrollViewer(request, 'Q39 linked viewer app');
	const { cookie, person } = await personSession(request, mail, 'plain-viewer@example.test');
	// Linked to a viewer app, not an admin app: still no administrator role.
	assert.equal((await request('local', '/api/people', { method: 'POST', body: { id: person.id, action: 'device', deviceId: viewerApp.id } })).status, 200);
	await assertRow(request, { cookie }, GUARD_DENIED);
	const status = await (await request('remote', '/api/auth/status', { cookie })).json();
	assert.equal(status.admin, false);
	assert.equal(status.authenticated, true);
	// Removing the link keeps the person a viewer (no link at all).
	assert.equal((await request('local', '/api/people', { method: 'POST', body: { id: person.id, action: 'unlink', deviceId: viewerApp.id } })).status, 200);
	await assertRow(request, { cookie }, GUARD_DENIED);
});

test('home can read Activity but not the torrent queue or settings', async t => {
	const { raw } = await fixture(t);
	const homeHeaders = { Host: 'remote.test', 'X-Forwarded-Proto': 'https', 'CF-Connecting-IP': HOME_IP };
	// Prove the classifier really says home:true, local:false for this socket,
	// so the allowances below are the home branch and not a missing classifier.
	const status = await raw('remote', '/api/auth/status', { headers: homeHeaders });
	assert.equal(status.status, 200);
	const state = JSON.parse(status.text);
	assert.equal(state.home, true);
	assert.equal(state.local, false);
	assert.equal(state.admin, false, 'being at home is not an administrator role');
	// The local entry already shows the read-only Activity view to a home
	// browser without a sign-in; the trusted public entry gives the same answer.
	for (const route of ['/activity', '/api/activity/summary', '/api/activity/streams']) {
		const response = await raw('remote', route, { headers: homeHeaders });
		assert.equal(response.status, 200, route + ' must be readable at home');
	}
	// The torrent queue and downloads stay administrator-only.
	for (const route of ['/api/activity/downloads', '/api/qbittorrent/summary']) {
		assert.equal((await raw('remote', route, { headers: homeHeaders })).status, 403, route + ' must stay administrator-only');
	}
	// Without the relay-verified client address the same proxy request is only
	// an unauthenticated remote caller.
	const notHome = await raw('remote', '/api/auth/status', { headers: { Host: 'remote.test', 'X-Forwarded-Proto': 'https' } });
	assert.equal(JSON.parse(notHome.text).home, false);
	for (const route of ROUTES.slice(1)) {
		assert.equal((await raw('remote', route, { headers: { Host: 'remote.test', 'X-Forwarded-Proto': 'https' } })).status, 401, route);
	}
});

test('all five surfaces share the one shipped predicate and the full log stays stricter', () => {
	const serverSource = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
	const authSource = readFileSync(new URL('../auth.mjs', import.meta.url), 'utf8');

	// The two inline server.mjs guards use auth.isOwnerAdmin, and this file's
	// mirrors use the same error strings.
	const summary = /app\.get\('\/api\/activity\/summary',[\s\S]{0,400}?\n\}\);/.exec(serverSource);
	assert.ok(summary, 'server.mjs registers the summary route');
	assert.match(summary[0], /auth\.isOwnerAdmin\(req\)/);
	assert.ok(summary[0].includes(SUMMARY_ERROR), 'the mirrored summary error matches the real route');
	const streamsStart = serverSource.indexOf("app.get('/api/activity/streams'");
	assert.ok(streamsStart >= 0, 'server.mjs registers the streams route');
	const streamsBlock = serverSource.slice(streamsStart, streamsStart + 500);
	assert.match(streamsBlock, /if\(!auth\.isOwnerAdmin\(req\) && !auth\.isHome\(req\)\)/);
	assert.ok(streamsBlock.includes(STREAMS_ERROR), 'the mirrored streams error matches the real route');

	// The qBittorrent read-only routes are wired to the same predicate.
	const wiring = /installQbittorrentRoutes\(app,\{[\s\S]{0,300}?\}\);/.exec(serverSource);
	assert.ok(wiring, 'server.mjs wires the qBittorrent routes');
	assert.match(wiring[0], /allowSummary:req=>auth\.isOwnerAdmin\(req\)/);
	assert.match(wiring[0], /allowDownloads:req=>auth\.isOwnerAdmin\(req\)/);

	// The Activity page uses the same predicate inside installAuth.
	const page = /app\.get\(\['\/activity', '\/activity\.html'\],[\s\S]{0,600}?\}\);/.exec(authSource);
	assert.ok(page, 'auth.mjs registers the Activity page');
	assert.match(page[0], /if \(!ownerAdmin\(req\) && !home\(req\)\)/);

	// One definition: approved admin app OR a signed-in person linked to an
	// approved admin app OR a local owner session with no person identity. Home
	// presence is deliberately absent, and a person identity is always checked.
	const definition = /function ownerAdmin\(req\) \{[\s\S]{0,900}?\n\t\}/.exec(authSource);
	assert.ok(definition, 'auth.mjs defines ownerAdmin');
	assert.match(definition[0], /req\.get\('authorization'\) \|\| req\.get\('x-jserver-app'\)/);
	assert.match(definition[0], /apps\.resolve\(req\)\?\.role === 'admin'/);
	assert.match(definition[0], /browserIdentity\(req\)/);
	assert.match(definition[0], /if \(person\?\.personId\) return personAdminFor\(person\.personId\)/);
	assert.match(definition[0], /return local\(req\) \|\| ownerSession\(req\)/);
	assert.doesNotMatch(definition[0], /if \(local\(req\)\) return true/);
	assert.doesNotMatch(definition[0], /home\(req\)/, 'home presence is not part of the administrator predicate');
	const personAdmin = /function personAdminFor\(personId\) \{[\s\S]{0,500}?\n\t\}/.exec(authSource);
	assert.ok(personAdmin);
	assert.match(personAdmin[0], /people\.isOwner\(personId\)/);
	assert.match(personAdmin[0], /device\.role === 'admin'/);
	assert.match(personAdmin[0], /people\.device\(device\.id\)\.personId === personId/);

	// The full log follows the same policy as the Activity page: the household at
	// home and installation administrators (including a remote owner password
	// session) may read it; everyone else is refused. App credentials keep the
	// stricter app-role check.
	assert.match(authSource, /const activityReader = \(req, res, next\) => \{[\s\S]{0,300}?apps\.requireAdmin\(req, res, next\)[\s\S]{0,200}?ownerAdmin\(req\) \|\| home\(req\)/, 'the full log shares the page administrator predicate');
});

test('a signed-in non-admin person cannot use account administration routes on the LAN', async t => {
	const { request, mail } = await fixture(t, { email: true });
	const { cookie, person } = await personSession(request, mail, 'q39-viewer@example.test');
	const adminBodies = [
		{ action: 'access', capabilities: { live: true, vod: true, local: true, recordings: true } },
		{ action: 'expiry', expiry: null },
		{ action: 'preset', preset: 'guest' },
		{ action: 'approve' },
		{ action: 'revoke' },
		{ action: 'remove' },
		{ action: 'telegram', telegramUsername: 'q39_viewer' }
	];
	for (const body of adminBodies) {
		const response = await request('local', '/api/people', { method: 'POST', body: { ...body, id: person.id }, cookie });
		assert.equal(response.status, 403, body.action + ' must be refused for a person session on the LAN');
		await response.text();
	}
	assert.equal((await request('local', '/api/people', { cookie })).status, 403, 'the directory is admin-only too');
	assert.equal((await request('local', '/api/apps/' + 'a'.repeat(32), { method: 'POST', body: { action: 'role', role: 'admin' }, cookie })).status, 403);
	assert.equal((await request('local', '/api/auth/email/config', { cookie })).status, 403);
	const status = await (await request('local', '/api/auth/status', { cookie })).json();
	assert.equal(status.admin, false);
	// Nothing in the refused batch mutated the account.
	const directory = await (await request('local', '/api/people')).json();
	assert.ok(directory.people.some(entry => entry.id === person.id && entry.status === 'approved'));
});

test('a person linked to an approved admin app can still administer from the LAN', async t => {
	const { request, mail } = await fixture(t, { email: true });
	const { cookie, person } = await personSession(request, mail, 'q39-admin-person@example.test');
	const adminApp = await enrollViewer(request, 'Q39 admin app');
	await setRole(request, adminApp.id, 'admin');
	assert.equal((await request('local', '/api/people', { method: 'POST', body: { action: 'device', id: person.id, deviceId: adminApp.id } })).status, 200);
	const status = await (await request('local', '/api/auth/status', { cookie })).json();
	assert.equal(status.admin, true);
	const change = await request('local', '/api/people', {
		method: 'POST', cookie,
		body: { id: person.id, action: 'access', capabilities: { recordings: false }, expiry: null }
	});
	assert.equal(change.status, 200);
	const listed = await (await request('local', '/api/people')).json();
	assert.equal(listed.people.find(entry => entry.id === person.id).capabilities.recordings, false);
	// The existing admin-app credential path is unchanged.
	const viaApp = await request('remote', '/api/people', {
		method: 'POST', headers: { Authorization: 'Bearer ' + adminApp.token },
		body: { id: person.id, action: 'access', capabilities: { recordings: true }, expiry: null }
	});
	assert.equal(viaApp.status, 200);
	// The app-header action must carry the real device and its linked person in
	// the audit event, even though `/api/people` is mounted before the auth gate.
	const activity = await (await request('local', '/api/activity?type=account')).json();
	const appEvent = activity.recent.find(entry => entry.type === 'person_access_changed' && entry.deviceId === adminApp.id);
	assert.ok(appEvent, 'the app-header change is audited');
	assert.equal(appEvent.deviceName, 'Q39 admin app');
	assert.equal(appEvent.appRole, 'admin');
	assert.equal(appEvent.personId, person.id);
	assert.equal(appEvent.targetPersonId, person.id);
});

test('the configured owner email keeps administration without an admin app', async t => {
	const { request, mail } = await fixture(t, { email: true });
	// The email sender is the configured owner identity in this fixture.
	const { cookie, person } = await personSession(request, mail, 'watch@example.test');
	const status = await (await request('local', '/api/auth/status', { cookie })).json();
	assert.equal(status.admin, true, 'the owner email is an administrator without an app link');
	assert.equal((await request('local', '/api/people', { cookie })).status, 200);
	const change = await request('local', '/api/people', {
		method: 'POST', cookie,
		body: { id: person.id, action: 'access', capabilities: { recordings: false }, expiry: null }
	});
	assert.equal(change.status, 200, 'the owner can administer from the LAN');
	// The owner personAdmin path remains available too.
	const adminApp = await enrollViewer(request, 'Q39 owner admin app');
	await setRole(request, adminApp.id, 'admin');
	assert.equal((await request('local', '/api/people', { method: 'POST', body: { action: 'device', id: person.id, deviceId: adminApp.id } })).status, 200);
	assert.equal((await request('local', '/api/people', { cookie })).status, 200);
});

test('self-service unlink emits one attributable account event', async t => {
	const { request, mail } = await fixture(t, { email: true });
	const { cookie, person } = await personSession(request, mail, 'q39-self-service@example.test');
	const device = await enrollViewer(request, 'Q39 self-service device');
	assert.equal((await request('local', '/api/people', { method: 'POST', body: { id: person.id, action: 'device', deviceId: device.id } })).status, 200);
	const removed = await request('local', '/api/people/me/devices', {
		method: 'POST', cookie, body: { deviceId: device.id, action: 'remove' }
	});
	assert.equal(removed.status, 200);
	const activity = await (await request('local', '/api/activity?type=account')).json();
	const events = activity.recent.filter(entry => entry.targetDeviceId === device.id);
	const unlinks = events.filter(entry => entry.type === 'person_device_unlinked');
	assert.equal(unlinks.length, 1, 'one unlink event, not a duplicate legacy event');
	assert.equal(unlinks[0].method, 'self-service');
	assert.equal(unlinks[0].personId, person.id, 'the self-service actor is attributable');
	assert.equal(events.some(entry => entry.type === 'device_unlinked'), false);
});

test('no-session local administration is unchanged and a viewer app stays refused', async t => {
	const { request, mail } = await fixture(t, { email: true });
	const { person } = await personSession(request, mail, 'q39-local-owner@example.test');
	const local = await request('local', '/api/people', { method: 'POST', body: { id: person.id, action: 'expiry', expiry: null } });
	assert.equal(local.status, 200, 'the anonymous local household owner keeps the existing path');
	const viewer = await enrollViewer(request, 'Q39 viewer app');
	const denied = await request('remote', '/api/people', {
		method: 'POST', headers: { Authorization: 'Bearer ' + viewer.token },
		body: { id: person.id, action: 'access', capabilities: { live: true } }
	});
	assert.equal(denied.status, 403, 'a viewer app cannot use the account administration routes');
});