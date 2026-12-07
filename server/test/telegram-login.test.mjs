import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { createPeople, allCapabilities, linkCodeMatches } from '../people.mjs';
import { createTelegramLogin } from '../telegram-login.mjs';
import { installAuth } from '../auth.mjs';
import { createActivity } from '../activity.mjs';

const PERSON_ID = 'a'.repeat(32);
const OTHER_ID = 'c'.repeat(32);
const EMAIL = 'viewer@example.test';
const BOT = 'tellybox_login_bot';
const minute = 60000;

function seed(t, overrides = {}, extraUsers = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-telegram-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'people.json'), JSON.stringify({
		users: {
			[PERSON_ID]: { id: PERSON_ID, email: EMAIL, name: 'Viewer', status: 'approved', created: 1, ...overrides },
			...extraUsers
		},
		sessions: {}, devices: {}, challenges: {}, secret: 'b'.repeat(64)
	}));
	return directory;
}

function fixture(t, overrides = {}, options = {}) {
	const directory = seed(t, overrides, options.users);
	const events = [], sent = [];
	let now = options.now ?? Date.UTC(2026, 0, 1, 12);
	const people = createPeople(directory, {
		clock: () => now,
		audit: { record: (type, identity, details) => events.push({ type, identity, details }) },
		telegramEnabled: () => options.enabled !== false,
		telegramBotUsername: () => options.bot ?? BOT,
		telegramSend: async message => { sent.push(message); },
		telegramLatencyFloor: options.floor ?? 1,
		...(options.deliver ? { deliver: options.deliver } : {})
	});
	return { directory, people, events, sent, advance: ms => { now += ms; }, now: () => now };
}

const codeFrom = text => /(\d{8})/.exec(String(text))?.[1] || '';
const challengeShape = value => Object.keys(value).sort();
const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(predicate) {
	for (let i = 0; i < 200; i++) { if (predicate()) return true; await tick(); }
	return false;
}

test('a link code is minted, consumed once and never listed', t => {
	const f = fixture(t);
	const minted = f.people.manage({ id: PERSON_ID, action: 'telegram-link' });
	assert.match(minted.code, /^[A-Z0-9]{8}$/);
	assert.equal(minted.expires, f.now() + 15 * minute);
	assert.equal(minted.url, `https://t.me/${BOT}?start=${minted.code}`);
	assert.equal(new URL(minted.url).searchParams.get('start'), minted.code);

	let person = f.people.list().people[0];
	assert.equal(person.telegramLinkCode, null, 'the directory listing never returns a live code');
	assert.equal(person.telegramLinkPending, true);

	const linked = f.people.consumeTelegramLink(minted.code.toLowerCase(), { chatId: '12345', username: '@Viewer_Name', name: 'Viewer' });
	assert.equal(linked.ok, true);
	person = f.people.list().people[0];
	assert.equal(person.telegramChatId, '12345');
	assert.equal(person.telegramUsername, 'Viewer_Name');
	assert.equal(person.loginChannel, 'telegram');
	assert.equal(person.telegramLinkCode, null);
	assert.equal(person.telegramLinkPending, false);
	assert.ok(f.events.some(event => event.type === 'telegram_linked' && event.identity.personId === PERSON_ID));

	// A second chat cannot replay or steal the consumed code.
	const stolen = f.people.consumeTelegramLink(minted.code, { chatId: '99999', username: 'Someone_Else' });
	assert.equal(stolen.ok, false);
	assert.equal(f.people.list().people[0].telegramChatId, '12345');
	const rejected = f.events.find(event => event.type === 'telegram_link_rejected');
	assert.ok(rejected);
	assert.equal(rejected.details.telegramUsername, 'Someone_Else');
	assert.ok(!JSON.stringify(f.events).includes(minted.code), 'codes never reach the audit log');
});

test('link code comparison is constant-time and tolerates different lengths', () => {
	assert.equal(linkCodeMatches('ABCD2345', 'abcd2345'), true);
	assert.equal(linkCodeMatches(' ABCD2345 ', 'ABCD2345'), true);
	assert.equal(linkCodeMatches('ABCD2345', 'ABCD2346'), false);
	assert.equal(linkCodeMatches('ABCD2345', 'ABCD234'), false);
	assert.equal(linkCodeMatches('A', 'LONGERCODE'), false);
	assert.equal(linkCodeMatches(null, 'ABCD2345'), false);
	assert.equal(linkCodeMatches('ABCD2345', ''), false);
	assert.doesNotThrow(() => linkCodeMatches('A', 'LONGERCODE'));
});

test('an expired link code is refused and cleared', t => {
	const f = fixture(t);
	const minted = f.people.manage({ id: PERSON_ID, action: 'telegram-link' });
	f.advance(16 * minute);
	const result = f.people.consumeTelegramLink(minted.code, { chatId: '12345', username: 'Viewer' });
	assert.equal(result.ok, false);
	assert.equal(result.reason, 'expired');
	const person = f.people.list().people[0];
	assert.equal(person.telegramLinkPending, false);
	assert.equal(person.telegramChatId, null);
	assert.ok(f.events.some(event => event.type === 'telegram_link_rejected' && event.details.reason === 'expired'));
});

test('an expired or revoked account cannot mint a code', t => {
	const expired = fixture(t, { expiry: Date.UTC(2025, 0, 1) });
	assert.throws(() => expired.people.manage({ id: PERSON_ID, action: 'telegram-link' }), error => error.status === 403);
	assert.ok(expired.events.some(event => event.type === 'login_blocked_expired' && event.details.channel === 'telegram'));

	const revoked = fixture(t, { status: 'revoked' });
	assert.throws(() => revoked.people.manage({ id: PERSON_ID, action: 'telegram-link' }), error => error.status === 403);
});

test('Telegram login is case-insensitive, strips @ and always sends to the stored chat id', async t => {
	const f = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const first = await f.people.requestTelegram('@viewer_one', '203.0.113.10');
	assert.equal(first.status, 'code-sent');
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].chatId, '4242', 'delivery uses the chat id, never the username');
	assert.match(codeFrom(f.sent[0].text), /^\d{8}$/);

	// A username change is display-only; the next request still targets chat 4242.
	f.people.manage({ id: PERSON_ID, action: 'telegram', telegramUsername: 'Viewer_Renamed' });
	await f.people.requestTelegram('VIEWER_RENAMED', '203.0.113.11');
	assert.equal(f.sent.length, 2);
	assert.equal(f.sent[1].chatId, '4242');
	assert.ok(f.sent.every(message => !String(message.chatId).startsWith('@')));
});

test('a slow Telegram delivery never delays or changes the request response', async t => {
	const directory = seed(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const sent = [];
	const now = Date.UTC(2026, 0, 1, 12);
	const people = createPeople(directory, {
		clock: () => now,
		telegramEnabled: () => true,
		telegramBotUsername: () => BOT,
		telegramSend: async message => { await new Promise(resolve => setTimeout(resolve, 200)); sent.push(message); }
	});
	const started = Date.now();
	const result = await people.requestTelegram('Viewer_One', '203.0.113.81');
	const elapsed = Date.now() - started;
	assert.equal(result.status, 'code-sent');
	assert.ok(elapsed < 60, `the response took ${elapsed}ms while delivery sleeps for 200ms`);
	assert.equal(sent.length, 0, 'delivery is detached from the response');
	await new Promise(resolve => setTimeout(resolve, 230));
	assert.equal(sent.length, 1, 'the detached delivery still happens');
	assert.equal(sent[0].chatId, '4242');
});

test('a failed Telegram delivery keeps the generic response and drops the challenge', async t => {
	const directory = seed(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const events = [];
	const now = Date.UTC(2026, 0, 1, 12);
	const people = createPeople(directory, {
		clock: () => now,
		telegramEnabled: () => true,
		telegramBotUsername: () => BOT,
		telegramSend: async () => { throw Error('delivery failed'); },
		telegramLatencyFloor: 1,
		audit: { record: (type, identity, details) => events.push({ type, identity, details }) }
	});
	const result = await people.requestTelegram('Viewer_One', '203.0.113.82');
	assert.equal(result.status, 'code-sent');
	await tick(); await tick();
	const state = JSON.parse(readFileSync(path.join(directory, 'people.json'), 'utf8'));
	assert.equal(Object.keys(state.challenges).length, 0, 'an undelivered code cannot be used');
	assert.ok(events.some(event => event.type === 'login_send_failed' && event.details.method === 'telegram'));
});

test('unknown usernames become one pending request; an approved unlinked person is asked to start the bot', async t => {
	const f = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const linked = await f.people.requestTelegram('viewer_one', '203.0.113.20');
	assert.equal(linked.status, 'code-sent');
	const unknown = await f.people.requestTelegram('Nobody_Here', '203.0.113.21');
	assert.deepEqual(unknown, { status: 'pending', method: 'telegram' });
	assert.equal(f.sent.length, 1, 'only the linked account received a message');
	assert.equal(Object.hasOwn(unknown, 'personId'), false, 'the pending reply never carries the person id');
	assert.equal(f.people.list().people.filter(person => person.status === 'pending' && person.telegramUsername === 'Nobody_Here').length, 1);

	// Approved but no chat id: the reply is identical to an unknown username, so
	// the page just asks the user to press Start.
	const unlinked = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: null });
	const result = await unlinked.people.requestTelegram('Viewer_One', '203.0.113.22');
	assert.deepEqual(result, { status: 'pending', method: 'telegram' });
	assert.deepEqual(result, unknown, 'an unlinked account is indistinguishable from an unknown username');
	assert.equal(Object.hasOwn(result, 'reason'), false);
	assert.equal(unlinked.sent.length, 0);
});

test('revoked and expired accounts are blocked before sending, with audit', async t => {
	const revoked = fixture(t, { status: 'revoked', loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const revokedResult = await revoked.people.requestTelegram('Viewer_One', '203.0.113.30');
	assert.equal(revokedResult.status, 'code-sent');
	assert.equal(revoked.sent.length, 0);
	assert.ok(revoked.events.some(event => event.type === 'login_failed' && event.details.method === 'telegram'));

	const expired = fixture(t, { expiry: Date.UTC(2025, 0, 1), loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const expiredResult = await expired.people.requestTelegram('Viewer_One', '203.0.113.31');
	assert.equal(expiredResult.status, 'code-sent');
	assert.equal(expired.sent.length, 0);
	assert.ok(expired.events.some(event => event.type === 'login_blocked_expired' && event.details.channel === 'telegram'));
});

test('the Telegram code is single-use and records a Telegram login_success', async t => {
	const f = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const request = await f.people.requestTelegram('Viewer_One', '203.0.113.40');
	const code = codeFrom(f.sent[0].text);
	const result = f.people.verify({ challenge: request.challenge, code, remember: false }, { ip: '203.0.113.40', browser: 'Test' });
	assert.match(result.token, /^[a-f0-9]{64}$/);
	assert.ok(f.events.some(event => event.type === 'login_success' && event.details.channel === 'telegram'));
	assert.throws(() => f.people.verify({ challenge: request.challenge, code }, { ip: '203.0.113.40' }), error => error.status === 401);
});

test('unlinking invalidates an outstanding Telegram sign-in code', async t => {
	const f = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const request = await f.people.requestTelegram('Viewer_One', '203.0.113.41');
	const code = codeFrom(f.sent[0].text);
	f.people.manage({ id: PERSON_ID, action: 'telegram-unlink' });
	assert.throws(() => f.people.verify({ challenge: request.challenge, code }, { ip: '203.0.113.41' }), error => error.status === 401);
	assert.equal(f.people.list().people[0].telegramChatId, null);
});

test('Telegram sends are rate-limited per chat without revealing the account', async t => {
	const f = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	for (let i = 0; i < 3; i++) await f.people.requestTelegram('Viewer_One', '203.0.113.5' + i);
	assert.equal(f.sent.length, 3);
	const limited = await f.people.requestTelegram('Viewer_One', '203.0.113.59');
	assert.deepEqual(challengeShape(limited), ['challenge', 'expiresIn', 'status']);
	assert.equal(limited.status, 'code-sent');
	assert.equal(f.sent.length, 3, 'the silent per-chat limit stops delivery');
});

test('Telegram requests are rate-limited per IP', async t => {
	const f = fixture(t);
	for (let i = 0; i < 8; i++) await f.people.requestTelegram('Nobody_Here', '203.0.113.60');
	await assert.rejects(() => f.people.requestTelegram('Nobody_Here', '203.0.113.60'), error => error.status === 429);
});

test('the feature is off without a token: status false, link 503, no Telegram API call', async t => {
	const f = fixture(t, {}, { enabled: false });
	assert.throws(() => f.people.manage({ id: PERSON_ID, action: 'telegram-link' }), error => error.status === 503 && /not enabled/i.test(error.message));
	await assert.rejects(() => f.people.requestTelegram('Viewer_One', '203.0.113.70'), error => error.status === 503);

	let calls = 0;
	const bot = createTelegramLogin({ token: '', fetch: async () => { calls++; throw Error('must not be called'); }, people: f.people, handleSignals: false, log: {} });
	const status = await bot.start();
	assert.equal(status.enabled, false);
	assert.equal(calls, 0);
	await assert.rejects(() => bot.pollOnce(), error => error.code === 'TELEGRAM_OFF');
	assert.equal(calls, 0);
});

test('a group- or world-readable token file disables the bot', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-telegram-mode-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const tokenFile = path.join(directory, 'telegram-login-token');
	const secret = 'test-only-not-a-token';
	writeFileSync(tokenFile, secret + '\n');
	const errors = [];
	let calls = 0;
	const fetchImpl = async () => { calls++; throw Error('must not be called'); };
	const make = () => createTelegramLogin({ tokenFile, fetch: fetchImpl, people: {}, handleSignals: false, log: { error: message => errors.push(message) } });

	chmodSync(tokenFile, 0o644);
	const loose = make();
	assert.equal(loose.status().enabled, false);
	await loose.start();
	assert.equal(calls, 0, 'getUpdates is never called with an unsafe token file');
	assert.ok(errors.some(message => message.includes(tokenFile) && /644/.test(message) && /0600|0400/.test(message)));
	assert.ok(!errors.join(' ').includes(secret), 'the token itself is never logged');

	chmodSync(tokenFile, 0o400);
	assert.equal(make().status().enabled, true);
	chmodSync(tokenFile, 0o600);
	assert.equal(make().status().enabled, true);
});

test('a missing token file is logged and disables the bot', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-telegram-missing-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const tokenFile = path.join(directory, 'not-mounted-token');
	const errors = [];
	let calls = 0;
	const bot = createTelegramLogin({
		tokenFile,
		fetch: async () => { calls++; throw Error('must not be called'); },
		people: {},
		handleSignals: false,
		log: { error: message => errors.push(message) }
	});
	assert.equal(bot.status().enabled, false);
	await bot.start();
	assert.equal(calls, 0, 'getUpdates is never called without a token');
	const line = errors.find(message => message.includes(tokenFile));
	assert.ok(line, 'the expected path is named in the diagnostic');
	assert.match(line, /off|not found/i);
	assert.ok(!line.includes('test-only'), 'no secret is logged');
});

test('a transient getMe failure is retried and link creation recovers', async t => {
	const directory = seed(t);
	const now = Date.UTC(2026, 0, 1, 12);
	let bot;
	const events = [], sent = [];
	const people = createPeople(directory, {
		clock: () => now,
		audit: { record: (type, identity, details) => events.push({ type, identity, details }) },
		telegramEnabled: () => bot.status().enabled,
		telegramBotUsername: () => bot.status().username,
		telegramSend: async message => { sent.push(message); },
		telegramLatencyFloor: 1
	});
	let getMe = 0, polls = 0;
	const fetchImpl = async url => {
		const method = url.split('/').pop();
		if (method === 'getMe') {
			getMe++;
			if (getMe === 1) throw Object.assign(Error('network down'), { name: 'TypeError' });
			return { ok: true, status: 200, json: async () => ({ ok: true, result: { username: BOT } }) };
		}
		if (method === 'getUpdates') {
			polls++;
			if (polls >= 2) bot.stop();
			return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
		}
		if (method === 'sendMessage') return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
		throw Error('unexpected ' + method);
	};
	bot = createTelegramLogin({ token: 'test-only-not-a-token', fetch: fetchImpl, people: () => people, handleSignals: false, log: {}, identityRetryBase: 0 });
	await bot.start();
	assert.ok(getMe >= 2, 'getMe was retried after the transient failure');
	assert.equal(bot.status().username, BOT);
	const minted = people.manage({ id: PERSON_ID, action: 'telegram-link' });
	assert.equal(minted.url, `https://t.me/${BOT}?start=${minted.code}`);
});

test('the poller learns the username, advances the offset, backs off and stops', async t => {
	const f = fixture(t);
	const minted = f.people.manage({ id: PERSON_ID, action: 'telegram-link' });
	const calls = [], delays = [];
	let bot;
	let polls = 0;
	const fetchImpl = async (url, init) => {
		const method = url.split('/').pop(), body = JSON.parse(init.body || '{}');
		calls.push({ method, body, url });
		if (method === 'getMe') return { ok: true, status: 200, json: async () => ({ ok: true, result: { username: BOT } }) };
		if (method === 'sendMessage') return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
		if (method === 'getUpdates') {
			polls++;
			if (polls === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: [{ update_id: 41, message: { chat: { id: 12345, type: 'private' }, from: { username: 'Viewer_One' }, text: '/start ' + minted.code } }] }) };
			if (polls === 2) throw Object.assign(Error('network down'), { name: 'TypeError' });
			bot.stop();
			return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
		}
		throw Error('unexpected ' + method);
	};
	bot = createTelegramLogin({ token: 'test-only-not-a-token', fetch: fetchImpl, people: f.people, handleSignals: false, log: {}, sleep: async ms => { delays.push(ms); }, backoffBase: 100, backoffMax: 1000 });
	await bot.start();

	assert.equal(bot.status().enabled, true);
	assert.equal(bot.status().username, BOT);
	assert.equal(calls.filter(call => call.method === 'getMe').length, 1, 'getMe is called once');
	const updates = calls.filter(call => call.method === 'getUpdates');
	assert.equal(updates.length, 3);
	assert.equal(updates[0].body.offset, 0);
	assert.equal(updates[1].body.offset, 42);
	assert.equal(updates[2].body.offset, 42);
	assert.deepEqual(delays, [100], 'one failure backs off once');
	assert.equal(bot.running, false);
	const person = f.people.list().people[0];
	assert.equal(person.telegramChatId, '12345');
	const replies = calls.filter(call => call.method === 'sendMessage');
	assert.ok(replies.some(call => String(call.body.chat_id) === '12345' && /linked/i.test(call.body.text)));
});

test('the poller has one loop and aborts it on shutdown', async t => {
	const f = fixture(t);
	let polls = 0, signal = null;
	const fetchImpl = async (url, init) => {
		const method = url.split('/').pop();
		if (method === 'getMe') return { ok: true, status: 200, json: async () => ({ ok: true, result: { username: BOT } }) };
		if (method === 'getUpdates') {
			polls++; signal = init.signal;
			return new Promise((resolve, reject) => {
				init.signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })), { once: true });
			});
		}
		throw Error('unexpected');
	};
	const bot = createTelegramLogin({ token: 'test-only-not-a-token', fetch: fetchImpl, people: f.people, handleSignals: false, log: {} });
	const started = bot.start();
	void bot.start();
	assert.equal(await waitFor(() => polls === 1), true);
	bot.stop();
	await started;
	assert.equal(signal.aborted, true);
	assert.equal(polls, 1, 'no second concurrent poller started');
	assert.equal(bot.running, false);
});

test('/start without a code, other commands and group chats are ignored; /stop unlinks', async t => {
	const f = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const bot = createTelegramLogin({ token: '', fetch: async () => { throw Error('no call'); }, people: f.people, handleSignals: false, log: {} });
	await bot.handleUpdate({ message: { chat: { id: 4242, type: 'private' }, text: '/hello' } });
	await bot.handleUpdate({ message: { chat: { id: 4242, type: 'private' }, text: '/start' } });
	await bot.handleUpdate({ message: { chat: { id: -100, type: 'group' }, text: '/stop' } });
	assert.equal(f.people.list().people[0].telegramChatId, '4242');
	// /stop from the linked chat clears the link but keeps the account.
	await bot.handleUpdate({ message: { chat: { id: 4242, type: 'private' }, text: '/stop' } });
	const person = f.people.list().people[0];
	assert.equal(person.telegramChatId, null);
	assert.equal(person.telegramUsername, '');
	assert.equal(person.loginChannel, 'email');
	assert.equal(person.status, 'approved');
	assert.ok(f.events.some(event => event.type === 'telegram_unlinked'));
});

test('a second chat cannot unlink someone else', async t => {
	const f = fixture(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const result = f.people.unlinkTelegramChat('99999', { ip: 'telegram' });
	assert.equal(result.ok, false);
	assert.equal(f.people.list().people[0].telegramChatId, '4242');
});

test('unknown, missing and linked-wrong verify responses are byte-identical', async t => {
	const directory = seed(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const app = express();
	app.use(express.json());
	const server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	const tokenFile = path.join(directory, 'telegram-token');
	writeFileSync(tokenFile, 'test-only-not-a-token\n', { mode: 0o600 });
	installAuth(app, {
		directory, publicDirectory: path.resolve('public'),
		localPort: server.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		audit: createActivity(directory), telegramTokenFile: tokenFile, telegramBotUsername: BOT, telegramStart: false,
		telegramFetch: async url => {
			if (url.endsWith('/sendMessage')) return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
			throw Error('unexpected ' + url);
		}
	});
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = `http://127.0.0.1:${server.address().port}`;
	const post = async (route, body) => fetch(base + route, {
		method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body)
	});
	const challengeFor = async username => (await (await post('/api/auth/telegram/code', { telegramUsername: username })).json()).challenge;
	const linked = await challengeFor('Viewer_One');
	const unknown = await challengeFor('Nobody_Here');
	const missing = 'd'.repeat(48);
	const verify = async challenge => {
		const response = await post('/api/auth/email/verify', { challenge, code: '00000000' });
		return { status: response.status, body: await response.text() };
	};
	const linkedResult = await verify(linked);
	const unknownResult = await verify(unknown);
	const missingResult = await verify(missing);
	assert.equal(linkedResult.status, 401);
	assert.equal(unknownResult.status, 401);
	assert.equal(missingResult.status, 401);
	assert.equal(unknownResult.body, linkedResult.body, 'unknown and linked accounts must not differ');
	assert.equal(missingResult.body, linkedResult.body, 'a missing challenge must not differ from a wrong code');
	assert.match(linkedResult.body, /not correct or has expired/i);
});

// A loaded host adds timer noise, so allow a 50-80ms per-sample window, a 25ms
// sample spread and a 10ms difference between class means. The security property
// is unchanged: every class pays the 50ms floor and none is consistently faster.
test('verify latency stays above the 50ms floor, within a 30ms window, with class means within 10ms', async t => {
	const directory = seed(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const app = express();
	app.use(express.json());
	const server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	const tokenFile = path.join(directory, 'telegram-token');
	writeFileSync(tokenFile, 'test-only-not-a-token\n', { mode: 0o600 });
	const floor = 50;
	installAuth(app, {
		directory, publicDirectory: path.resolve('public'),
		localPort: server.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		audit: createActivity(directory), verifyLatencyFloor: floor,
		telegramTokenFile: tokenFile, telegramBotUsername: BOT, telegramStart: false,
		telegramFetch: async url => {
			if (url.endsWith('/sendMessage')) return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
			throw Error('unexpected ' + url);
		}
	});
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = `http://127.0.0.1:${server.address().port}`;
	const post = async (route, body) => fetch(base + route, {
		method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body)
	});
	const challengeFor = async username => (await (await post('/api/auth/telegram/code', { telegramUsername: username })).json()).challenge;
	const linked = await challengeFor('Viewer_One');
	const unknown = await challengeFor('Nobody_Here');
	const missing = 'f'.repeat(48);
	const bodies = new Set(), samples = [], groups = { linked: [], unknown: [], missing: [] };
	const sample = async (name, challenge) => {
		const started = Date.now();
		const response = await post('/api/auth/email/verify', { challenge, code: '00000000' });
		const elapsed = Date.now() - started;
		assert.equal(response.status, 401);
		bodies.add(await response.text());
		samples.push(elapsed);
		groups[name].push(elapsed);
	};
	for (let i = 0; i < 5; i++) await sample('linked', linked);
	for (let i = 0; i < 5; i++) await sample('unknown', unknown);
	for (let i = 0; i < 5; i++) await sample('missing', missing);

	assert.equal(bodies.size, 1, 'all failure bodies are identical');
	// No sample may fall below the floor or drift far beyond it.
	for (const elapsed of samples) assert.ok(elapsed >= floor && elapsed <= floor + 30, `verify took ${elapsed}ms, expected ${floor}-${floor + 30}ms`);
	const spread = Math.max(...samples) - Math.min(...samples);
	assert.ok(spread <= 25, `verify latency spread was ${spread}ms across ${samples.join(',')}`);
	const mean = values => values.reduce((total, value) => total + value, 0) / values.length;
	const means = ['linked', 'unknown', 'missing'].map(name => mean(groups[name]));
	assert.ok(Math.max(...means) - Math.min(...means) <= 10,
		`class means differ by ${(Math.max(...means) - Math.min(...means)).toFixed(1)}ms: linked ${means[0].toFixed(1)}, unknown ${means[1].toFixed(1)}, missing ${means[2].toFixed(1)}`);
});

test('an expired Telegram challenge is audited with the Telegram channel', async t => {
	const directory = seed(t, { loginChannel: 'telegram', telegramUsername: 'Viewer_One', telegramChatId: '4242' });
	const app = express();
	app.use(express.json());
	const server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	const tokenFile = path.join(directory, 'telegram-token');
	writeFileSync(tokenFile, 'test-only-not-a-token\n', { mode: 0o600 });
	const audit = createActivity(directory);
	let now = Date.UTC(2026, 0, 1, 12);
	installAuth(app, {
		directory, publicDirectory: path.resolve('public'),
		localPort: server.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		audit, clock: () => now, verifyLatencyFloor: 1,
		telegramTokenFile: tokenFile, telegramBotUsername: BOT, telegramStart: false,
		telegramFetch: async url => {
			if (url.endsWith('/sendMessage')) return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
			throw Error('unexpected ' + url);
		}
	});
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = `http://127.0.0.1:${server.address().port}`;
	const post = async (route, body) => fetch(base + route, {
		method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body)
	});
	const challenge = (await (await post('/api/auth/telegram/code', { telegramUsername: 'Viewer_One' })).json()).challenge;
	now += 11 * minute;
	const response = await post('/api/auth/email/verify', { challenge, code: '00000000' });
	assert.equal(response.status, 401);
	const event = audit.snapshot().recent.find(entry => entry.type === 'login_failed' && entry.step === 'verify-code' && entry.channel === 'telegram');
	assert.ok(event, 'the failure is labelled with the Telegram channel');
	assert.match(event.reason, /Telegram/);
	assert.ok(!/email/i.test(event.reason), 'an expired Telegram code is not reported as an email failure');

	// A missing challenge has no channel to report, but it must not be labelled email either.
	await post('/api/auth/email/verify', { challenge: 'e'.repeat(48), code: '00000000' });
	const recent = audit.snapshot().recent;
	const neutral = recent.find(entry => entry.type === 'login_failed' && entry.step === 'verify-code' && /sign-in code/i.test(entry.reason || ''));
	assert.ok(neutral, 'a missing challenge gets a neutral reason');
	assert.ok(!recent.some(entry => entry.type === 'login_failed' && entry.step === 'verify-code' && entry.channel === 'email'), 'no Telegram-shaped failure is filed as email');
});

test('the API reports Telegram only with a token and the link route is usable', async t => {
	const directory = seed(t);
	const app = express();
	app.use(express.json());
	const server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	const audit = createActivity(directory);
	const tokenFile = path.join(directory, 'telegram-token');
	writeFileSync(tokenFile, 'test-only-not-a-token\n', { mode: 0o600 });
	const access = installAuth(app, {
		directory, publicDirectory: path.resolve('public'),
		localPort: server.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		audit, telegramTokenFile: tokenFile, telegramBotUsername: BOT, telegramStart: false
	});
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = `http://127.0.0.1:${server.address().port}`;
	const request = (route, body) => fetch(base + route, {
		method: body === undefined ? 'GET' : 'POST',
		headers: body === undefined ? {} : { 'Content-Type': 'application/json', Origin: base },
		body: body === undefined ? undefined : JSON.stringify(body)
	});

	const status = await (await request('/api/auth/status')).json();
	assert.equal(status.telegram, true);
	assert.equal(status.telegramBot, BOT);
	assert.equal(status.telegramReady, true);
	assert.ok(!JSON.stringify(status).includes('test-only-not-a-token'), 'the token never leaves the process');

	const minted = await request('/api/people', { id: PERSON_ID, action: 'telegram-link' });
	assert.equal(minted.status, 200);
	const result = await minted.json();
	assert.match(result.code, /^[A-Z0-9]{8}$/);
	assert.equal(result.url, `https://t.me/${BOT}?start=${result.code}`);

	const listed = await (await request('/api/people')).json();
	assert.equal(listed.telegram.enabled, true);
	assert.equal(listed.telegram.username, BOT);
	assert.equal(listed.telegram.valid, true);
	assert.equal(listed.people[0].telegramLinkCode, null, 'the listing never repeats the code');
	assert.equal(listed.people[0].telegramLinkPending, true);

	const unlinked = await request('/api/people', { id: PERSON_ID, action: 'telegram-unlink' });
	assert.equal(unlinked.status, 200);
	assert.equal((await (await request('/api/people')).json()).people[0].telegramChatId, null);
	assert.equal(access.telegram.status().enabled, true);
});

test('the link route returns a clear 503 when the bot is off', async t => {
	const directory = seed(t);
	const app = express();
	app.use(express.json());
	const server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	installAuth(app, {
		directory, publicDirectory: path.resolve('public'),
		localPort: server.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		audit: createActivity(directory), telegramTokenFile: path.join(directory, 'missing-token')
	});
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = `http://127.0.0.1:${server.address().port}`;
	const status = await (await fetch(base + '/api/auth/status')).json();
	assert.equal(status.telegram, false);
	const response = await fetch(base + '/api/people', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: base },
		body: JSON.stringify({ id: PERSON_ID, action: 'telegram-link' })
	});
	assert.equal(response.status, 503);
	assert.match((await response.json()).error, /not enabled/i);
});
