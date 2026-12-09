import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installAuth } from '../auth.mjs';
import { createActivity } from '../activity.mjs';
import { createTelegramLogin } from '../telegram-login.mjs';

const ADMIN_ID = 'a'.repeat(32);
const ADMIN2_ID = 'b'.repeat(32);
const VIEWER_ID = 'c'.repeat(32);
const ADMIN_DEVICE_ID = 'd'.repeat(32);
const ADMIN_CHAT = '111';
const ADMIN2_CHAT = '222';
const VIEWER_CHAT = '333';
const BOT = 'tellybox_login_bot';
const TOKEN = 'test-only-not-a-token';
const day = 86400000;

const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(predicate) {
	for (let i = 0; i < 200; i++) { if (predicate()) return true; await tick(); }
	return false;
}

function seed(directory, now = Date.UTC(2026, 0, 1, 12)) {
	writeFileSync(path.join(directory, 'people.json'), JSON.stringify({
		users: {
			[ADMIN_ID]: { id: ADMIN_ID, email: 'owner@example.test', name: 'Owner', status: 'approved', created: 1, owner: true, telegramChatId: ADMIN_CHAT, telegramUsername: 'Owner' },
			// Administrator through the established admin-app link, not ownership.
			[ADMIN2_ID]: { id: ADMIN2_ID, email: 'admin2@example.test', name: 'Admin Two', status: 'approved', created: 1, telegramChatId: ADMIN2_CHAT, telegramUsername: 'AdminTwo' },
			[VIEWER_ID]: { id: VIEWER_ID, email: 'viewer@example.test', name: 'Viewer', status: 'approved', created: 1, telegramChatId: VIEWER_CHAT, telegramUsername: 'Viewer' }
		},
		sessions: {}, devices: { [ADMIN_DEVICE_ID]: ADMIN2_ID }, challenges: {}, secret: 'e'.repeat(64)
	}));
	writeFileSync(path.join(directory, 'apps.json'), JSON.stringify({
		['f'.repeat(64)]: { id: ADMIN_DEVICE_ID, name: 'Admin phone', code: '', status: 'approved', role: 'admin', created: 1, approved: 1, expires: now + 365 * day }
	}));
}

const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
const ok = result => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });

async function fixture(t, { token = TOKEN } = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-tg-device-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	seed(directory);
	const app = express();
	app.use(express.json());
	const local = await listen(app);
	const remote = await listen(app);
	t.after(() => { local.closeAllConnections(); remote.closeAllConnections(); local.close(); remote.close(); });
	const audit = createActivity(directory);
	const tokenFile = path.join(directory, 'telegram-token');
	if (token !== null) writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
	const calls = [], revoked = [];
	const fetchImpl = async (url, init) => {
		const method = url.split('/').pop(), body = JSON.parse(init?.body || '{}');
		calls.push({ method, body, url });
		if (method === 'sendMessage') return ok({ message_id: calls.length });
		if (method === 'answerCallbackQuery') return ok(true);
		throw Error('unexpected ' + method);
	};
	const access = installAuth(app, {
		directory, audit, publicDirectory: path.resolve('public'),
		localPort: local.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		trustedProxies: ['127.0.0.1'], homeTrustedProxy: '127.0.0.1',
		publicOrigin: 'https://127.0.0.1:' + remote.address().port,
		telegramTokenFile: token === null ? path.join(directory, 'missing-token') : tokenFile,
		telegramBotUsername: BOT, telegramStart: false, telegramFetch: fetchImpl, telegramLog: {},
		onRevoke: key => revoked.push(key)
	});
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = side => `http://127.0.0.1:${(side === 'local' ? local : remote).address().port}`;
	const call = (side, route, body, bearer, extra = {}) => fetch(base(side) + route, {
		method: body ? 'POST' : 'GET',
		headers: {
			...(body ? { 'Content-Type': 'application/json', Origin: base(side) } : {}),
			...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
			...(side === 'remote' ? { 'X-Forwarded-Proto': 'https', Origin: 'https://127.0.0.1:' + remote.address().port } : {}),
			...extra
		},
		body: body ? JSON.stringify(body) : undefined
	});
	return { access, audit, calls, call, directory, revoked };
}

const messages = calls => calls.filter(call => call.method === 'sendMessage').map(call => call.body);
const STABLE = { 'X-Tellybox-Client': 'android-tv', 'X-Tellybox-Device-Id': '12345678-1234-1234-1234-123456789abc' };
const remoteEnrol = async (f, name = 'Remote TV', extra = { 'X-Tellybox-Client': 'android-tv' }) => (await f.call('remote', '/api/apps/enroll', { name }, undefined, extra)).json();
const storedApps = directory => JSON.parse(readFileSync(path.join(directory, 'apps.json'), 'utf8'));
const storedDevice = (directory, id) => Object.values(storedApps(directory)).find(record => record.id === id);
const callbackUpdate = (chat, data, id) => ({ callback_query: { id, from: { id: Number(chat) }, data, message: { chat: { id: Number(chat), type: 'private' } } } });

test('a pending enrolment notifies every admin chat once, never a plain viewer', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f);
	assert.equal(device.status, 'pending');
	assert.match(device.code, /^[A-F0-9]{8}$/);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	await tick();
	const sends = messages(f.calls);
	assert.deepEqual(sends.map(send => String(send.chat_id)).sort(), [ADMIN_CHAT, ADMIN2_CHAT].sort());
	assert.ok(!sends.some(send => String(send.chat_id) === VIEWER_CHAT), 'a non-admin chat is never notified');
	for (const send of sends) {
		assert.match(send.text, /Remote TV/);
		assert.match(send.text, /Platform: tv/);
		assert.match(send.text, /127\.0\.0\.1/);
		assert.ok(send.text.includes(device.code));
		assert.deepEqual(send.reply_markup.inline_keyboard[0].map(button => button.callback_data), [`dev:${device.code}:approve`, `dev:${device.code}:deny`]);
		assert.ok(!send.text.includes(TOKEN));
		assert.ok(!JSON.stringify(send).includes(TOKEN), 'the bot token never reaches a message');
	}
	// Re-enrolling the same pending request is not a new enrolment.
	await f.call('remote', '/api/apps/enroll', { name: 'Remote TV' }, device.token);
	await tick(); await tick();
	assert.equal(messages(f.calls).length, 2, 'the notification is sent once per enrolment');
});

test('home and local enrolments auto-approve without a notification', async t => {
	const f = await fixture(t);
	const device = await (await f.call('local', '/api/apps/enroll', { name: 'Home TV' })).json();
	assert.equal(device.status, 'approved');
	await tick(); await tick();
	assert.equal(messages(f.calls).length, 0);
	// An already-approved device does not notify on a repeat enrolment either.
	await f.call('local', '/api/apps/enroll', { name: 'Home TV' }, device.token);
	await tick(); await tick();
	assert.equal(messages(f.calls).length, 0);
});

test('no token means no notification, no callbacks and no state change', async t => {
	const f = await fixture(t, { token: null });
	const device = await remoteEnrol(f);
	assert.equal(device.status, 'pending');
	await tick(); await tick();
	assert.equal(f.calls.length, 0, 'the transport is never called without a token');
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${device.code}:approve`, 'cb-off'));
	await tick();
	assert.equal(f.calls.length, 0);
	assert.equal(storedDevice(f.directory, device.id).status, 'pending');
});

test('an admin approve button marks the device approved and audits the Telegram actor', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${device.code}:approve`, 'cb-approve'));
	const record = storedDevice(f.directory, device.id);
	assert.equal(record.status, 'approved');
	assert.equal(record.role, 'viewer');
	assert.equal(record.code, '');
	assert.ok(Number.isFinite(record.approved));
	assert.ok(Math.abs(record.expires - (Date.now() + 365 * day)) < 60000, 'the one-year expiry matches the web approve route');
	const event = f.audit.snapshot().recent.find(entry => entry.type === 'device_approved_telegram');
	assert.ok(event, 'the Telegram approval is audited');
	assert.equal(event.personId, ADMIN_ID);
	assert.equal(event.deviceId, device.id);
	assert.equal(event.browser, 'Telegram login bot');
	const answerIndex = f.calls.findIndex(call => call.method === 'answerCallbackQuery' && call.body.callback_query_id === 'cb-approve');
	const confirmationIndex = f.calls.findIndex((call, index) => index > answerIndex && call.method === 'sendMessage' && /Approved/.test(call.body.text));
	assert.ok(answerIndex >= 0, 'the callback is acknowledged');
	assert.ok(confirmationIndex > answerIndex, 'the outcome follows the acknowledgement');
	// An approved device re-enrolling is not a new request.
	const before = messages(f.calls).length;
	const again = await (await f.call('remote', '/api/apps/enroll', { name: 'Remote TV' }, device.token)).json();
	assert.equal(again.status, 'approved');
	await tick(); await tick();
	assert.equal(messages(f.calls).length, before, 'approved devices do not trigger a notification');
});

test('a deny button declines the request, disconnects the device and clears the code', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	const before = f.revoked.length;
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN2_CHAT, `dev:${device.code}:deny`, 'cb-deny'));
	const record = storedDevice(f.directory, device.id);
	assert.equal(record.status, 'declined', 'deny is a reversible decline, not a tombstone');
	assert.notEqual(record.status, 'revoked');
	assert.equal(record.role, 'viewer');
	assert.equal(record.code, '');
	assert.ok(Math.abs(record.expires - (Date.now() + 30 * day)) < 60000);
	assert.ok(f.revoked.slice(before).some(key => key.startsWith('app:')), 'the device is disconnected');
	const me = await (await f.call('remote', '/api/apps/me', undefined, device.token)).json();
	assert.equal(me.status, 'declined', 'the app is told the request was declined');
	const event = f.audit.snapshot().recent.find(entry => entry.type === 'device_denied_telegram');
	assert.ok(event);
	assert.equal(event.personId, ADMIN2_ID);
});

test('a declined device can ask again and gets a fresh code and one new notification', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f, 'Declined TV', STABLE);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	const oldCode = device.code;
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${oldCode}:deny`, 'cb-decline'));
	assert.equal(storedDevice(f.directory, device.id).status, 'declined');
	// The cleared code cannot approve or deny anything.
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${oldCode}:approve`, 'cb-old-code'));
	assert.equal(storedDevice(f.directory, device.id).status, 'declined');
	const before = messages(f.calls).length;
	const again = await remoteEnrol(f, 'Declined TV', STABLE);
	assert.equal(again.status, 'pending', 'the same device is never locked out by a decline');
	assert.equal(again.id, device.id);
	assert.notEqual(again.code, oldCode);
	assert.ok(await waitFor(() => messages(f.calls).length >= before + 2));
	const fresh = messages(f.calls).slice(before);
	assert.equal(fresh.length, 2, 'one notification per admin for the new request');
	assert.ok(fresh.every(send => send.text.includes(again.code)));
	assert.ok(fresh.every(send => !send.text.includes(oldCode)));
	const record = storedDevice(f.directory, device.id);
	assert.equal(record.status, 'pending');
	assert.equal(record.code, again.code);
});

test('an administrator can approve a declined record from the web', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${device.code}:deny`, 'cb-web-approve'));
	assert.equal(storedDevice(f.directory, device.id).status, 'declined');
	const response = await f.call('local', `/api/apps/${device.id}`, { action: 'approve', role: 'viewer' });
	assert.equal(response.status, 200);
	const approved = await response.json();
	assert.equal(approved.status, 'approved');
	assert.equal(approved.role, 'viewer');
	assert.equal(approved.code, '');
	const me = await (await f.call('remote', '/api/apps/me', undefined, device.token)).json();
	assert.equal(me.status, 'approved');
});

test('the web reject action declines rather than revoking', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f, 'Web decline TV');
	const response = await f.call('local', `/api/apps/${device.id}`, { action: 'decline' });
	assert.equal(response.status, 200);
	const record = storedDevice(f.directory, device.id);
	assert.equal(record.status, 'declined');
	assert.notEqual(record.status, 'revoked');
	assert.equal(record.code, '');
});

test('revoke still tombstones the record and clears its code', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f, 'Tombstone TV', STABLE);
	assert.equal(device.status, 'pending');
	assert.ok(device.code);
	const response = await f.call('local', `/api/apps/${device.id}`, { action: 'revoke' });
	assert.equal(response.status, 200);
	const record = storedDevice(f.directory, device.id);
	assert.equal(record.status, 'revoked');
	assert.equal(record.code, '');
	const again = await f.call('remote', '/api/apps/enroll', { name: 'Tombstone TV' }, undefined, STABLE);
	assert.equal(again.status, 403, 'revoke remains a permanent tombstone');
});

test('a non-admin chat is refused and changes nothing', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	await f.access.telegram.handleUpdate(callbackUpdate(VIEWER_CHAT, `dev:${device.code}:approve`, 'cb-viewer'));
	const record = storedDevice(f.directory, device.id);
	assert.equal(record.status, 'pending');
	assert.equal(record.code, device.code);
	assert.ok(!f.audit.snapshot().recent.some(entry => entry.type === 'device_approved_telegram' || entry.type === 'device_denied_telegram'));
	const refused = messages(f.calls).find(send => String(send.chat_id) === VIEWER_CHAT);
	assert.match(refused.text, /Not authorised/i);
	const answer = f.calls.find(call => call.method === 'answerCallbackQuery' && call.body.callback_query_id === 'cb-viewer');
	assert.match(answer.body.text, /Not authorised/i);
});

test('unknown, expired and replayed codes are no-ops that answer Already handled', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f, 'Expired TV');
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	const unknown = device.code === 'FFFFFFFF' ? 'EEEEEEEE' : 'FFFFFFFF';
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${unknown}:approve`, 'cb-unknown'));
	assert.equal(storedDevice(f.directory, device.id).status, 'pending');
	// Expire the pending request without deciding it.
	const file = path.join(f.directory, 'apps.json'), entries = storedApps(f.directory);
	for (const record of Object.values(entries)) if (record.id === device.id) record.expires = Date.now() - 1;
	writeFileSync(file, JSON.stringify(entries));
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${device.code}:approve`, 'cb-expired'));
	assert.equal(storedDevice(f.directory, device.id).status, 'pending', 'an expired request is left untouched');
	const answers = messages(f.calls).filter(send => /Already handled/.test(send.text));
	assert.equal(answers.length, 2);
	// A replay after a real approval is also inert.
	const fresh = await remoteEnrol(f, 'Replay TV');
	await waitFor(() => messages(f.calls).some(send => send.text.includes(fresh.code)));
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${fresh.code}:approve`, 'cb-first'));
	assert.equal(storedDevice(f.directory, fresh.id).status, 'approved');
	const beforeReplay = messages(f.calls).filter(send => /Already handled/.test(send.text)).length;
	await f.access.telegram.handleUpdate(callbackUpdate(ADMIN_CHAT, `dev:${fresh.code}:deny`, 'cb-replay'));
	assert.equal(storedDevice(f.directory, fresh.id).status, 'approved', 'a replay cannot deny an approved device');
	const afterReplay = messages(f.calls).filter(send => /Already handled/.test(send.text)).length;
	assert.equal(afterReplay, beforeReplay + 1, 'the replay still answers Already handled');
});

test('the callback is acknowledged even when the decision throws', async t => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		const method = url.split('/').pop(), body = JSON.parse(init?.body || '{}');
		calls.push({ method, body });
		if (method === 'answerCallbackQuery') return ok(true);
		if (method === 'sendMessage') return ok({ message_id: 1 });
		throw Error('unexpected ' + method);
	};
	const bot = createTelegramLogin({
		token: TOKEN, fetch: fetchImpl, handleSignals: false, log: {},
		people: { list: () => ({ people: [{ id: ADMIN_ID, name: 'Owner', telegramChatId: ADMIN_CHAT }] }) },
		personAdmin: () => true,
		deviceDecide: async () => { throw Error('store unavailable'); }
	});
	await bot.handleUpdate(callbackUpdate(ADMIN_CHAT, 'dev:ABCD1234:approve', 'cb-fail'));
	assert.ok(calls.some(call => call.method === 'answerCallbackQuery' && call.body.callback_query_id === 'cb-fail'));
	assert.ok(calls.some(call => call.method === 'sendMessage' && /could not be updated/i.test(call.body.text)));
});

test('the /approve text fallback works from an admin chat', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	await f.access.telegram.handleUpdate({ message: { chat: { id: Number(ADMIN_CHAT), type: 'private' }, text: `/approve ${device.code.toLowerCase()}` } });
	const record = storedDevice(f.directory, device.id);
	assert.equal(record.status, 'approved');
	assert.equal(record.code, '');
	assert.ok(f.audit.snapshot().recent.some(entry => entry.type === 'device_approved_telegram' && entry.personId === ADMIN_ID));
});

test('group callbacks and group commands are ignored', async t => {
	const f = await fixture(t);
	const device = await remoteEnrol(f);
	assert.ok(await waitFor(() => messages(f.calls).length >= 2));
	const before = messages(f.calls).length;
	await f.access.telegram.handleUpdate({ callback_query: { id: 'cb-group', from: { id: Number(ADMIN_CHAT) }, data: `dev:${device.code}:approve`, message: { chat: { id: -100123, type: 'group' } } } });
	await f.access.telegram.handleUpdate({ message: { chat: { id: -100123, type: 'group' }, text: `/approve ${device.code}` } });
	await tick();
	assert.equal(storedDevice(f.directory, device.id).status, 'pending');
	assert.equal(messages(f.calls).length, before, 'nothing is sent to a group');
});
