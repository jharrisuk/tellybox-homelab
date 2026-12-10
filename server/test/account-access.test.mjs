import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { installAuth } from '../auth.mjs';
import { createPeople, allCapabilities } from '../people.mjs';
import { createCapabilityGuard, routeCapabilities, playbackCapability, deniedPlaybackCapability, capabilityForDownload, downloadCapabilityDenial } from '../account-access.mjs';
import { createActivity } from '../activity.mjs';

const EMAIL = 'viewer@example.test';
const HOME_IP = '203.0.113.7';

function listen(app) {
	return new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
}

async function fixture(t, directory, extra = {}) {
	const app = express();
	app.use(express.json());
	const local = await listen(app), remote = await listen(app);
	t.after(() => { local.closeAllConnections(); remote.closeAllConnections(); local.close(); remote.close(); });
	const publicOrigin = `https://127.0.0.1:${remote.address().port}`;
	const messages = [];
	const audit = createActivity(directory);
	let now = 1_700_000_000_000;
	const access = installAuth(app, {
		directory, publicDirectory: path.resolve('public'),
		localPort: local.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		audit, emailDelivery: async message => { messages.push(message); },
		publicOrigin, trustedProxies: ['127.0.0.1'], homeTrustedProxy: '127.0.0.1',
		homeNetwork: { matches: ip => ip === HOME_IP }, clock: () => now,
		...extra
	});
	app.use(createCapabilityGuard(access.resolveCapabilities));
	const ok = (req, res) => res.json({ ok: true });
	const routes = [
		['get', '/api/live-guide'], ['get', '/api/web/live-guide'], ['get', '/api/dispatcharr/channels'], ['get', '/api/catchup'], ['get', '/api/sport-today'],
		['get', '/api/web/items'], ['get', '/api/web/items/one'], ['post', '/api/web/home'], ['get', '/api/web/home'],
		['get', '/api/search'], ['get', '/api/web/releases'], ['get', '/api/web/recommendations'],
		['get', '/api/items'], ['get', '/api/items/one'], ['get', '/api/libraries'], ['get', '/api/local-recordings'],
		['get', '/api/recordings'], ['post', '/api/recordings'], ['post', '/api/recordings/one/cancel'], ['get', '/api/recording-files/one']
	];
	for (const [method, route] of routes) app[method](route, ok);
	app.post('/api/play', ok);
	app.get('/images/:id/:kind', ok);
	app.get('/api/web/art/:kind/:id', ok);
	app.get('/api/web/tmdb-art/:type/:id/:kind', ok);
	const downloadInfo = (req, res) => {
		const denied = downloadCapabilityDenial(access.capabilitiesForViewer(req.jserverViewer));
		if (denied) return res.status(403).json({ code: 'CAPABILITY_DISABLED', capability: denied });
		res.json({ ok: true });
	};
	app.get('/api/downloads/:id/info', downloadInfo);
	app.get('/api/episode-downloads/:id/info', downloadInfo);
	app.all('/api/downloads/:id/file', downloadInfo);
	app.all('/api/episode-downloads/:id/file', downloadInfo);
	app.get('/stream/continuous', (req, res) => { res.write('first chunk'); });
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = side => `http://127.0.0.1:${(side === 'local' ? local : remote).address().port}`;
	const request = (side, route, body, cookie, headers = {}) => fetch(base(side) + route, {
		method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
		headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: base(side) }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { request, audit, access, messages, base, publicOrigin, homeHeaders: { 'CF-Connecting-IP': HOME_IP, 'X-Forwarded-Proto': 'https' }, advance(ms) { now += ms; }, now: () => now };
}

async function createAccount(f, { email = EMAIL, expiry = null, capabilities = null, ip = '' } = {}) {
	const remoteHeaders = ip ? { 'CF-Connecting-IP': ip } : {};
	const config = await f.request('local', '/api/auth/email/config', { enabled: true, key: 're_fixture_only_123456', from: 'watch@example.test' });
	assert.equal(config.status, 200);
	await f.request('remote', '/api/auth/email/code', { email }, undefined, remoteHeaders);
	let people = (await (await f.request('local', '/api/people')).json()).people;
	const person = people.find(p => p.email === email);
	assert.ok(person, 'the pending person exists');
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'approve' })).status, 200);
	if (capabilities) assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities })).status, 200);
	if (expiry !== null) assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'expiry', expiry })).status, 200);
	const challenge = await (await f.request('remote', '/api/auth/email/code', { email }, undefined, remoteHeaders)).json();
	const message = f.messages.filter(entry => entry.type === 'code' && entry.email === email).at(-1);
	assert.ok(message, 'the code email was delivered for ' + email + ' (' + JSON.stringify(challenge) + ')');
	assert.ok(challenge.challenge, 'the challenge was issued for ' + email);
	const verify = await f.request('remote', '/api/auth/email/verify', { challenge: challenge.challenge, code: message.code }, undefined, remoteHeaders);
	assert.equal(verify.status, 200);
	const cookie = verify.headers.get('set-cookie').split(';')[0];
	people = (await (await f.request('local', '/api/people')).json()).people;
	return { person: people.find(p => p.id === person.id), cookie };
}

async function enroll(f, name = 'Test device') {
	const response = await f.request('local', '/api/apps/enroll', { name });
	assert.equal(response.status, 201);
	return response.json();
}

test('people migration is additive, idempotent and exposes expiry and capabilities', t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-migrate-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const id = 'a'.repeat(32);
	writeFileSync(path.join(directory, 'people.json'), JSON.stringify({
		users: { [id]: { id, email: EMAIL, name: EMAIL, status: 'approved', created: 1 } },
		sessions: {}, devices: {}, challenges: {}, secret: 'b'.repeat(64)
	}));
	const people = createPeople(directory, { clock: () => 1000 });
	let user = people.list().people[0];
	assert.deepEqual(user.capabilities, allCapabilities);
	assert.equal(user.expiry, null);
	assert.equal(user.loginChannel, 'email');
	assert.equal(user.expired, false);
	assert.equal(user.telegramChatId, null);
	assert.equal(user.telegramUsername, '');
	assert.equal(user.telegramLinkCode, null);
	assert.equal(user.telegramLinkExpires, null);

	people.manage({ id, action: 'expiry', expiry: 500 });
	people.manage({ id, action: 'capabilities', capabilities: { recordings: false } });
	people.manage({ id, action: 'telegram', telegramUsername: '@tellybox_owner', telegramChatId: '12345', loginChannel: 'telegram' });
	user = people.list().people[0];
	assert.equal(user.expiry, 500);
	assert.deepEqual(user.capabilities, { ...allCapabilities, recordings: false });
	assert.equal(user.expired, true);
	assert.equal(user.loginChannel, 'telegram');
	assert.equal(user.telegramUsername, 'tellybox_owner');
	assert.equal(user.telegramChatId, '12345');

	// Reopening must preserve explicitly changed values rather than resetting them.
	const reopened = createPeople(directory, { clock: () => 1000 });
	user = reopened.list().people[0];
	assert.equal(user.expiry, 500);
	assert.deepEqual(user.capabilities, { ...allCapabilities, recordings: false });
	assert.equal(user.loginChannel, 'telegram');
	assert.equal(user.telegramUsername, 'tellybox_owner');
	assert.throws(() => reopened.manage({ id, action: 'expiry', expiry: 'not-a-date' }), /expiry/i);
	assert.throws(() => reopened.manage({ id, action: 'capabilities', capabilities: { live: 'yes' } }), /on or off/i);
	assert.throws(() => reopened.manage({ id, action: 'telegram', telegramUsername: 'bad name' }), /Telegram username/i);
});

test('expired logins are refused at request and verify and are audited', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-login-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	await f.request('local', '/api/auth/email/config', { enabled: true, key: 're_fixture_only_123456', from: 'watch@example.test' });
	await f.request('remote', '/api/auth/email/code', { email: EMAIL });
	const person = (await (await f.request('local', '/api/people')).json()).people[0];
	await f.request('local', '/api/people', { id: person.id, action: 'approve' });
	await f.request('local', '/api/people', { id: person.id, action: 'expiry', expiry: f.now() - 1 });
	const blocked = await f.request('remote', '/api/auth/email/code', { email: EMAIL });
	assert.equal(blocked.status, 403);
	assert.equal((await blocked.json()).error, 'This account has expired.');
	assert.ok(f.audit.snapshot().recent.some(entry => entry.type === 'login_blocked_expired' && entry.personId === person.id));
	assert.ok(f.audit.snapshot().recent.some(entry => entry.type === 'login_failed' && entry.reason === 'Account expired'));

	// A code requested before expiry cannot be consumed after expiry.
	const second = mkdtempSync(path.join(tmpdir(), 'tellybox-account-verify-'));
	t.after(() => rmSync(second, { recursive: true, force: true }));
	const g = await fixture(t, second);
	await g.request('local', '/api/auth/email/config', { enabled: true, key: 're_fixture_only_123456', from: 'watch@example.test' });
	await g.request('remote', '/api/auth/email/code', { email: EMAIL });
	const pending = (await (await g.request('local', '/api/people')).json()).people[0];
	await g.request('local', '/api/people', { id: pending.id, action: 'approve' });
	const challenge = await (await g.request('remote', '/api/auth/email/code', { email: EMAIL })).json();
	await g.request('local', '/api/people', { id: pending.id, action: 'expiry', expiry: g.now() + 1000 });
	g.advance(2000);
	const verify = await g.request('remote', '/api/auth/email/verify', { challenge: challenge.challenge, code: g.messages.at(-1).code });
	assert.equal(verify.status, 403);
	assert.equal((await verify.json()).error, 'This account has expired.');
	assert.ok(g.audit.snapshot().recent.some(entry => entry.type === 'login_blocked_expired' && entry.personId === pending.id));
});

test('each content capability returns 403 and re-enabling restores access', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-caps-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f);
	const groups = {
		live: [['get', '/api/live-guide'], ['get', '/api/web/live-guide'], ['get', '/api/dispatcharr/channels'], ['get', '/api/catchup'], ['get', '/api/sport-today']],
		vod: [['get', '/api/web/items'], ['get', '/api/web/items/one'], ['post', '/api/web/home'], ['get', '/api/search'], ['get', '/api/web/releases']],
		local: [['get', '/api/items'], ['get', '/api/items/one'], ['get', '/api/libraries']]
	};
	for (const [capability, routes] of Object.entries(groups)) {
		assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { [capability]: false } })).status, 200);
		for (const [method, route] of routes) {
			const body = method === 'post' ? {} : undefined;
			const response = await f.request('remote', route, body, cookie);
			assert.equal(response.status, 403, `${capability} ${method} ${route}`);
			const payload = await response.json();
			assert.equal(payload.code, 'CAPABILITY_DISABLED');
			assert.equal(payload.capability, capability);
		}
		const playIds = { live: 'dispatch-live-' + 'a'.repeat(36), vod: 'dispatch-movie-1', local: 'local-item-1' };
		const play = await f.request('remote', '/api/play', { id: playIds[capability] }, cookie);
		assert.equal(play.status, 403, `${capability} play`);
		assert.equal((await play.json()).capability, capability);
		const payment = await (await f.request('remote', '/api/capabilities', undefined, cookie)).json();
		assert.equal(payment.access[capability], false);
		assert.equal(payment.capabilities[capability], false);
		assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { [capability]: true } })).status, 200);
		assert.equal((await f.request('remote', routes[0][1], routes[0][0] === 'post' ? {} : undefined, cookie)).status, 200);
	}
});

test('recordings are blocked, hidden in the payload and can be restored', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-recordings-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { capabilities: { recordings: false } });
	for (const [method, route] of [
		['get', '/api/recordings'], ['post', '/api/recordings'], ['post', '/api/recordings/one/cancel'],
		['get', '/api/recording-files/one'], ['get', '/api/local-recordings'], ['get', '/api/items?type=recordings']
	]) {
		const response = await f.request('remote', route, method === 'post' ? {} : undefined, cookie);
		assert.equal(response.status, 403, `${method} ${route}`);
		assert.equal((await response.json()).capability, 'recordings');
	}
	const play = await f.request('remote', '/api/play', { id: 'dispatch-recording-1' }, cookie);
	assert.equal(play.status, 403);
	assert.equal((await play.json()).capability, 'recordings');
	const payload = await (await f.request('remote', '/api/capabilities', undefined, cookie)).json();
	assert.equal(payload.access.recordings, false);
	assert.equal(payload.capabilities.recordings, false);
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { recordings: true } })).status, 200);
	assert.equal((await f.request('remote', '/api/recordings', undefined, cookie)).status, 200);
});

test('a signed-in limited person is restricted at home while an unauthenticated home stays full', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-home-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { capabilities: { live: false, vod: false, local: false, recordings: false } });
	assert.equal((await f.request('home', '/api/web/items', undefined, undefined, f.homeHeaders)).status, 200);
	assert.equal((await f.request('home', '/api/web/items', undefined, cookie, f.homeHeaders)).status, 403);
	assert.equal((await f.request('local', '/api/web/items', undefined, cookie)).status, 403);
	assert.equal((await f.request('local', '/api/web/items')).status, 200);
	assert.equal((await (await f.request('local', '/api/auth/status', undefined, cookie)).json()).capabilities.live, false);
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { live: true, vod: true, local: true, recordings: true } })).status, 200);
	assert.equal((await f.request('home', '/api/web/items', undefined, cookie, f.homeHeaders)).status, 200);
});

test('linked devices inherit the person while unlinked devices and admin devices keep their access', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-devices-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person } = await createAccount(f, { capabilities: { live: false, vod: false, local: false, recordings: false } });
	const linked = await enroll(f, 'Linked viewer');
	assert.equal((await f.request('local', '/api/people', { action: 'device', id: person.id, deviceId: linked.id })).status, 200);
	const denied = await f.request('remote', '/api/web/items', undefined, undefined, { Authorization: 'Bearer ' + linked.token });
	assert.equal(denied.status, 403);
	assert.equal((await denied.json()).capability, 'vod');
	const me = await (await f.request('remote', '/api/apps/me', undefined, undefined, { Authorization: 'Bearer ' + linked.token })).json();
	assert.deepEqual(me.capabilities, { live: false, vod: false, local: false, recordings: false });
	assert.equal(me.loginChannel, 'email');
	assert.equal(me.expiry, null);

	const unlinked = await enroll(f, 'Unlinked viewer');
	assert.equal((await f.request('remote', '/api/web/items', undefined, undefined, { Authorization: 'Bearer ' + unlinked.token })).status, 200);

	const admin = await enroll(f, 'Admin TV');
	assert.equal((await f.request('local', `/api/apps/${admin.id}`, { action: 'role', role: 'admin' })).status, 200);
	assert.equal((await f.request('local', '/api/people', { action: 'device', id: person.id, deviceId: admin.id })).status, 200);
	assert.equal((await f.request('remote', '/api/web/items', undefined, undefined, { Authorization: 'Bearer ' + admin.token })).status, 200);
	const adminMe = await (await f.request('remote', '/api/apps/me', undefined, undefined, { Authorization: 'Bearer ' + admin.token })).json();
	assert.deepEqual(adminMe.capabilities, allCapabilities);
	assert.equal(adminMe.expired, false);
});

test('expiry blocks an already-open session and sweeps its streams', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-expiry-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { expiry: f.now() + 1000 });
	const stream = await f.request('remote', '/stream/continuous', undefined, cookie);
	const reader = stream.body.getReader();
	await reader.read();
	f.advance(2000);
	await f.access.sweepExpired();
	await assert.rejects(reader.read());
	assert.equal((await f.request('remote', '/api/items', undefined, cookie)).status, 401);
	// Once the email session is gone a home/local browser is the household
	// owner again, which is the documented exemption; the signed-in check below
	// is the one that must fail before the sweep removes the cookie.
	assert.equal((await f.request('home', '/api/web/items', undefined, cookie, f.homeHeaders)).status, 200);
	const listed = (await (await f.request('local', '/api/people')).json()).people.find(item => item.id === person.id);
	assert.equal(listed.expired, true);

	// A second account proves the request gate itself, before the periodic sweep.
	const second = await createAccount(f, { email: 'second@example.test', expiry: f.now() + 1000, ip: '198.51.100.9' });
	f.advance(2000);
	const status = await (await f.request('remote', '/api/auth/status', undefined, second.cookie)).json();
	assert.equal(status.expired, true);
	const blockedHome = await f.request('home', '/api/items', undefined, second.cookie, f.homeHeaders);
	assert.equal(blockedHome.status, 403);
	assert.equal((await blockedHome.json()).code, 'ACCOUNT_EXPIRED');
	assert.equal((await f.request('remote', '/api/items', undefined, second.cookie)).status, 401);
});

test('a combined access change with a past expiry evicts the session immediately', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-access-sweep-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { expiry: f.now() + 60000 });
	assert.equal((await (await f.request('remote', '/api/auth/email/me', undefined, cookie)).json()).status, 'approved');
	// No manual sweep and no 60-second advance: the route itself must evict a
	// person made expired by the combined dialog action.
	const response = await f.request('local', '/api/people', { id: person.id, action: 'access', expiry: f.now() - 1, capabilities: { live: true, vod: true, local: true, recordings: true } });
	assert.equal(response.status, 200);
	const after = await (await f.request('remote', '/api/auth/email/me', undefined, cookie)).json();
	assert.equal(after.status, 'signed-out');
	// `preset` is covered by the same route branch; the static check keeps that
	// wiring honest because every shipped preset is future or never-expiring.
	const source = readFileSync(new URL('../auth.mjs', import.meta.url), 'utf8');
	assert.match(source, /\['expiry', 'access', 'preset'\]\.includes\(req\.body\?\.action\)/);
});

test('expiry also cuts a linked app device off and extending the date restores it', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-app-expiry-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person } = await createAccount(f, { expiry: f.now() + 1000 });
	const device = await enroll(f, 'TV');
	assert.equal((await f.request('local', '/api/people', { action: 'device', id: person.id, deviceId: device.id })).status, 200);
	assert.equal((await f.request('remote', '/api/web/items', undefined, undefined, { Authorization: 'Bearer ' + device.token })).status, 200);
	f.advance(2000);
	f.access.sweepExpired();
	const denied = await f.request('remote', '/api/web/items', undefined, undefined, { Authorization: 'Bearer ' + device.token });
	assert.equal(denied.status, 403);
	assert.equal((await denied.json()).code, 'ACCOUNT_EXPIRED');
	await f.request('local', '/api/people', { id: person.id, action: 'expiry', expiry: f.now() + 60000 });
	assert.equal((await f.request('remote', '/api/web/items', undefined, undefined, { Authorization: 'Bearer ' + device.token })).status, 200);
});

test('account payloads expose capabilities, expiry and login channel', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-payload-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { expiry: f.now() + 60000, capabilities: { vod: false } });
	const status = await (await f.request('remote', '/api/auth/status', undefined, cookie)).json();
	assert.deepEqual(status.capabilities, { ...allCapabilities, vod: false });
	assert.equal(status.expiry, f.now() + 60000);
	assert.equal(status.loginChannel, 'email');
	assert.equal(status.expired, false);
	const capabilities = await (await f.request('remote', '/api/capabilities', undefined, cookie)).json();
	assert.deepEqual(capabilities.access, { ...allCapabilities, vod: false });
	assert.deepEqual(capabilities.capabilities, { ...allCapabilities, vod: false });
	assert.equal(capabilities.expiry, f.now() + 60000);
	assert.equal(capabilities.expired, false);
	const listed = (await (await f.request('local', '/api/people')).json()).people.find(item => item.id === person.id);
	assert.equal(listed.expired, false);
});

test('livetv item enumeration and live playback stay live-gated while the local library works', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-livetv-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { capabilities: { live: false, local: true } });
	const guide = await f.request('remote', '/api/items?type=livetv', undefined, cookie);
	assert.equal(guide.status, 403);
	assert.equal((await guide.json()).capability, 'live');
	// Express routing is case-insensitive and non-strict, so the gate must be too.
	assert.equal((await f.request('remote', '/API/ITEMS?type=livetv', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/api/items/?type=livetv', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/API/LIVE-GUIDE', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/api/sport-today', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/api/items', undefined, cookie)).status, 200);
	const livePlay = await f.request('remote', '/api/play', { id: 'dispatch-live-' + 'a'.repeat(36) }, cookie);
	assert.equal(livePlay.status, 403);
	assert.equal((await livePlay.json()).capability, 'live');
	assert.equal((await f.request('remote', '/api/play', { id: 'local-item-1' }, cookie)).status, 200);
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { live: true } })).status, 200);
	assert.equal((await f.request('remote', '/api/items?type=livetv', undefined, cookie)).status, 200);
});

test('downloads fail closed when either catalogue capability is off', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-downloads-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { capabilities: { local: false } });
	const item = 'a'.repeat(32);
	for (const route of [`/api/downloads/${item}/info`, `/api/downloads/${item}/file`, `/api/episode-downloads/${item}/info`, `/api/episode-downloads/${item}/file`]) {
		const response = await f.request('remote', route, undefined, cookie);
		assert.equal(response.status, 403, route);
		assert.equal((await response.json()).capability, 'local');
	}
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { local: true, vod: false } })).status, 200);
	const vodBlocked = await f.request('remote', `/api/downloads/${item}/info`, undefined, cookie);
	assert.equal(vodBlocked.status, 403);
	assert.equal((await vodBlocked.json()).capability, 'vod');
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { local: true, vod: true } })).status, 200);
	assert.equal((await f.request('remote', `/api/downloads/${item}/info`, undefined, cookie)).status, 200);
	assert.equal((await f.request('remote', `/api/episode-downloads/${item}/file`, undefined, cookie)).status, 200);
});

test('artwork is gated once both library capabilities are off', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-art-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const f = await fixture(t, directory);
	const { person, cookie } = await createAccount(f, { capabilities: { local: false, vod: false } });
	assert.equal((await f.request('remote', '/images/one/primary', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/api/web/art/movie/1', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/api/web/tmdb-art/movie/1/poster', undefined, cookie)).status, 403);
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { local: true } })).status, 200);
	assert.equal((await f.request('remote', '/images/one/primary', undefined, cookie)).status, 200);
	// /api/web/art is VOD artwork, so local-only access must not reveal it.
	assert.equal((await f.request('remote', '/api/web/art/movie/1', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/api/web/tmdb-art/movie/1/poster', undefined, cookie)).status, 403);
	assert.equal((await f.request('local', '/api/people', { id: person.id, action: 'capabilities', capabilities: { local: false, vod: true } })).status, 200);
	assert.equal((await f.request('remote', '/images/one/primary', undefined, cookie)).status, 403);
	assert.equal((await f.request('remote', '/api/web/art/movie/1', undefined, cookie)).status, 200);
	assert.equal((await f.request('remote', '/api/web/tmdb-art/movie/1/poster', undefined, cookie)).status, 200);
});

test('playback source classification drives active-session revocation', () => {
	assert.equal(playbackCapability({ itemId: 'dispatch-live-' + 'a'.repeat(36) }), 'live');
	assert.equal(playbackCapability({ itemId: 'catchup-123' }), 'live');
	assert.equal(playbackCapability({ itemId: 'dispatch-recording-7' }), 'recordings');
	assert.equal(playbackCapability({ itemId: 'dispatch-movie-7' }), 'vod');
	assert.equal(playbackCapability({ itemId: 'a'.repeat(32) }), 'local');
	assert.equal(playbackCapability({ itemId: 'x', nonstop: true }), 'live');
	assert.equal(deniedPlaybackCapability({ ...allCapabilities, vod: false }, { itemId: 'dispatch-movie-7' }), 'vod');
	assert.equal(deniedPlaybackCapability({ ...allCapabilities, local: false }, { itemId: 'a'.repeat(32) }), 'local');
	assert.equal(deniedPlaybackCapability({ ...allCapabilities, recordings: false }, { itemId: 'dispatch-recording-7' }), 'recordings');
	assert.equal(deniedPlaybackCapability({ ...allCapabilities, live: false }, { itemId: 'dispatch-live-' + 'a'.repeat(36) }), 'live');
	assert.equal(deniedPlaybackCapability(allCapabilities, { itemId: 'dispatch-movie-7' }), '');
	assert.equal(capabilityForDownload({ Id: 'dispatch-movie-7' }), 'vod');
	assert.equal(capabilityForDownload({ Source: 'streamed' }), 'vod');
	assert.equal(capabilityForDownload({ Id: 'a'.repeat(32) }), 'local');
	assert.equal(downloadCapabilityDenial(allCapabilities), '');
	assert.equal(downloadCapabilityDenial({ ...allCapabilities, local: false }), 'local');
	assert.equal(downloadCapabilityDenial({ ...allCapabilities, vod: false }), 'vod');
	assert.deepEqual(routeCapabilities({ method: 'GET', path: '/api/items', query: { type: 'livetv' } }), ['live']);
	assert.deepEqual(routeCapabilities({ method: 'GET', path: '/api/items', query: { type: 'recordings' } }), ['local', 'recordings']);
	assert.deepEqual(routeCapabilities({ method: 'GET', path: '/api/items', query: {} }), ['local']);
	assert.deepEqual(routeCapabilities({ method: 'GET', path: '/api/sport-today', query: {} }), ['live']);
	assert.deepEqual(routeCapabilities({ method: 'GET', path: '/api/web/art/movie/1', query: {} }), ['vod']);
});

test('server mounts the capability guard and re-checks downloads and active sessions', () => {
	const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
	assert.match(source, /app\.use\(createCapabilityGuard\(auth\.resolveCapabilities\)\)/);
	assert.match(source, /function downloadable[\s\S]*downloadCapabilityDenial\(capabilities\)/);
	assert.match(source, /function sessionCapabilityDenied\(session\)[\s\S]*deniedPlaybackCapability/);
	assert.match(source, /const blockedCapability=sessionCapabilityDenied\(session\)/);
	assert.match(source, /const deniedCapability=sessionCapabilityDenied\(session\)/);
});
