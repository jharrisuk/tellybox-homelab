import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createPeople, allCapabilities } from '../people.mjs';
import { createTelegramLogin } from '../telegram-login.mjs';

const PERSON_ID = 'a'.repeat(32);
const ADMIN_ID = 'b'.repeat(32);
const BOT = 'tellybox_login_bot';

function baseUser(overrides = {}) {
	return {
		id: PERSON_ID, email: 'viewer@example.test', name: 'Viewer', status: 'approved', created: Date.UTC(2026, 0, 1, 12),
		expiry: null, capabilities: { ...allCapabilities }, loginChannel: 'telegram',
		telegramChatId: '4242', telegramUsername: 'Viewer_One', telegramLinkCode: null, telegramLinkExpires: null,
		...overrides
	};
}

function fixture(t, users = {}, options = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-tg-request-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'people.json'), JSON.stringify({ users, sessions: {}, devices: {}, challenges: {}, secret: 'c'.repeat(64) }));
	const events = [], sent = [];
	let now = Date.UTC(2026, 0, 1, 12);
	const people = createPeople(directory, {
		clock: () => now,
		audit: { record: (type, identity, details) => events.push({ type, identity, details }) },
		telegramEnabled: () => options.enabled !== false,
		telegramBotUsername: () => BOT,
		telegramSend: async message => { sent.push(message); },
		telegramLatencyFloor: options.floor ?? 0,
		...(options.deliver ? { deliver: options.deliver } : {})
	});
	return { directory, people, events, sent, advance: ms => { now += ms; }, now: () => now };
}

const readPeople = directory => JSON.parse(readFileSync(path.join(directory, 'people.json'), 'utf8'));

test('an unknown Telegram username creates one pending person and a second request reuses it', async t => {
	const f = fixture(t);
	const first = await f.people.requestTelegram('@New_Viewer', '203.0.113.10');
	assert.deepEqual(first, { status: 'pending', method: 'telegram' });
	assert.equal('personId' in first || 'challenge' in first || 'chatId' in first, false, 'the pending reply carries no internal id');
	const created = f.people.list().people.filter(person => person.telegramUsername === 'New_Viewer');
	assert.equal(created.length, 1);
	assert.equal(created[0].status, 'pending');
	assert.equal(created[0].loginChannel, 'telegram');
	assert.equal(created[0].telegramChatId, null);
	assert.equal(created[0].expiry, null);
	assert.deepEqual({ ...created[0].capabilities }, { ...allCapabilities });
	assert.ok(f.events.some(event => event.type === 'person_requested' && event.details.personId === created[0].id));

	const second = await f.people.requestTelegram('new_viewer', '203.0.113.11');
	assert.deepEqual(second, { status: 'pending', method: 'telegram' });
	assert.equal(f.people.list().people.filter(person => String(person.telegramUsername).toLowerCase() === 'new_viewer').length, 1, 'no duplicate person');
	assert.equal(f.sent.length, 0, 'a request alone never sends a message');
});

test('a bare /start links the pending request, notifies administrators and is idempotent', async t => {
	const requester = baseUser({ id: PERSON_ID, name: 'New_Viewer', email: '', status: 'pending', telegramUsername: 'New_Viewer', telegramChatId: null });
	const admin = baseUser({ id: ADMIN_ID, email: 'owner@example.test', name: 'Owner', telegramUsername: 'Owner_One', telegramChatId: '999' });
	const f = fixture(t, { [PERSON_ID]: requester, [ADMIN_ID]: admin });
	const calls = [];
	const bot = createTelegramLogin({
		token: 'test-only-not-a-token',
		username: BOT,
		fetch: async (url, init) => {
			calls.push({ method: url.split('/').pop(), body: JSON.parse(init.body || '{}') });
			return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
		},
		people: f.people,
		personAdmin: id => id === ADMIN_ID,
		handleSignals: false,
		log: {}
	});
	const update = { message: { chat: { id: 5150, type: 'private' }, from: { username: 'New_Viewer', first_name: 'New' }, text: '/start' } };
	await bot.handleUpdate(update);

	const linked = f.people.list().people.find(person => person.id === PERSON_ID);
	assert.equal(linked.telegramChatId, '5150');
	assert.equal(linked.status, 'pending', 'linking never approves anyone');
	assert.ok(f.events.some(event => event.type === 'person_telegram_linked' && event.details.targetPersonId === PERSON_ID));
	const replies = calls.filter(call => call.method === 'sendMessage');
	assert.ok(replies.some(call => String(call.body.chat_id) === '5150' && call.body.text === 'Request received. The owner will approve your access. You can close this chat.'));
	assert.ok(replies.some(call => String(call.body.chat_id) === '999' && call.body.text === 'New Tellybox access request: @New_Viewer'));
	assert.ok(!JSON.stringify(f.events).includes('5150'), 'the chat id never reaches the audit log');
	assert.ok(replies.every(call => !/\b\d{8}\b/.test(call.body.text)), 'no code is ever messaged');

	const peopleBefore = f.people.list().people.length;
	const noticesBefore = calls.filter(call => call.method === 'sendMessage' && String(call.body.chat_id) === '999').length;
	await bot.handleUpdate(update);
	assert.equal(f.people.list().people.length, peopleBefore, 'a second /start does not duplicate the person');
	assert.equal(f.people.list().people.find(person => person.id === PERSON_ID).telegramChatId, '5150');
	assert.equal(calls.filter(call => call.method === 'sendMessage' && String(call.body.chat_id) === '999').length, noticesBefore, 'a repeated /start does not notify twice');
});

test('/start never creates a person and asks an unknown username to request access first', async t => {
	const f = fixture(t);
	const calls = [];
	const bot = createTelegramLogin({
		token: 'test-only-not-a-token',
		username: BOT,
		fetch: async (url, init) => {
			calls.push({ method: url.split('/').pop(), body: JSON.parse(init.body || '{}') });
			return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
		},
		people: f.people,
		personAdmin: () => false,
		handleSignals: false,
		log: {}
	});
	await bot.handleUpdate({ message: { chat: { id: 6161, type: 'private' }, from: { username: 'Nobody_Here' }, text: '/start' } });
	assert.equal(f.people.list().people.length, 0, '/start alone never creates an account');
	const replies = calls.filter(call => call.method === 'sendMessage');
	assert.equal(replies.length, 1);
	assert.equal(replies[0].body.text, 'Ask the owner to add you, or request access on the sign-in page first.');
});

test('an approved request links without a new notice, then receives a code', async t => {
	const approved = baseUser({ id: PERSON_ID, status: 'approved', telegramUsername: 'Viewer_One', telegramChatId: null });
	const admin = baseUser({ id: ADMIN_ID, email: 'owner@example.test', name: 'Owner', telegramUsername: 'Owner_One', telegramChatId: '999' });
	const f = fixture(t, { [PERSON_ID]: approved, [ADMIN_ID]: admin });
	const calls = [];
	const bot = createTelegramLogin({
		token: 'test-only-not-a-token',
		username: BOT,
		fetch: async (url, init) => {
			calls.push({ method: url.split('/').pop(), body: JSON.parse(init.body || '{}') });
			return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
		},
		people: f.people,
		personAdmin: id => id === ADMIN_ID,
		handleSignals: false,
		log: {}
	});
	await bot.handleUpdate({ message: { chat: { id: 5150, type: 'private' }, from: { username: 'Viewer_One' }, text: '/start' } });
	assert.equal(f.people.list().people.find(person => person.id === PERSON_ID).telegramChatId, '5150');
	const replies = calls.filter(call => call.method === 'sendMessage');
	assert.ok(replies.some(call => String(call.body.chat_id) === '5150' && call.body.text === 'You are linked. Return to the sign-in page and press Send my code.'));
	assert.ok(!replies.some(call => String(call.body.chat_id) === '999'), 'no new-request notice for an approved account');

	const result = await f.people.requestTelegram('Viewer_One', '203.0.113.20');
	assert.equal(result.status, 'code-sent');
	assert.match(result.challenge, /^[a-f0-9]{48}$/);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].chatId, '5150');
	assert.match(f.sent[0].text, /\b\d{8}\b/);
});

test('an approved but unlinked request is indistinguishable from an unknown one', async t => {
	const f = fixture(t, { [PERSON_ID]: baseUser({ telegramChatId: null }) });
	const unlinked = await f.people.requestTelegram('Viewer_One', '203.0.113.21');
	const unknown = await f.people.requestTelegram('Someone_New', '203.0.113.22');
	assert.deepEqual(unlinked, { status: 'pending', method: 'telegram' });
	assert.deepEqual(unknown, unlinked, 'the reply cannot distinguish an account from an unknown username');
	assert.equal(Object.hasOwn(unlinked, 'reason'), false);
	assert.equal(f.sent.length, 0);
});

test('revoked and expired requests keep the generic reply, send nothing and change nothing', async t => {
	const cases = [
		['revoked', { status: 'revoked' }, 'login_failed'],
		['expired', { status: 'approved', expiry: Date.UTC(2025, 0, 1) }, 'login_blocked_expired']
	];
	for (const [name, overrides, eventType] of cases) {
		const f = fixture(t, { [PERSON_ID]: baseUser(overrides) });
		const before = readPeople(f.directory).users[PERSON_ID];
		const result = await f.people.requestTelegram('Viewer_One', '203.0.113.30');
		assert.equal(result.status, 'code-sent', name);
		assert.match(result.challenge, /^[a-f0-9]{48}$/, name);
		assert.equal(f.sent.length, 0, name);
		assert.deepEqual(readPeople(f.directory).users[PERSON_ID], before, `${name} person unchanged`);
		assert.ok(f.events.some(event => event.type === eventType), `${name} audited`);
	}
});

test('the Telegram daily request cap cannot exhaust the email budget', async t => {
	const f = fixture(t);
	for (let i = 0; i < 200; i++) {
		const result = await f.people.requestTelegram(`Request_${String(i).padStart(3, '0')}`, `198.51.100.${i}`);
		assert.equal(result.status, 'pending');
	}
	await assert.rejects(() => f.people.requestTelegram('Request_Overflow', '198.51.100.250'), error => error.status === 429);
	assert.equal(f.people.list().people.length, 200);

	// The exhausted Telegram budget must not block a new email request.
	f.people.configure({ enabled: true, from: 'watch@example.test', key: 're_fixture_only_123456' });
	const email = await f.people.requestEmail('fresh@example.test', '198.51.100.251');
	assert.deepEqual(email, { status: 'pending' });
	assert.equal(f.people.list().people.length, 201);
});

test('new Telegram requests share the 1000-person directory cap', async t => {
	const users = {};
	for (let i = 0; i < 1000; i++) {
		const id = i.toString(16).padStart(32, '0');
		users[id] = baseUser({ id, email: `p${i}@example.test`, name: `P${i}`, telegramUsername: `Person_${1000 + i}`, telegramChatId: '1' });
	}
	const f = fixture(t, users);
	await assert.rejects(() => f.people.requestTelegram('New_Request', '203.0.113.40'), error => error.status === 503);
	assert.equal(f.people.list().people.length, 1000);
});

test('Telegram requests remain rate-limited per IP', async t => {
	const f = fixture(t);
	for (let i = 0; i < 8; i++) await f.people.requestTelegram(`Limit_${i}`, '203.0.113.60');
	await assert.rejects(() => f.people.requestTelegram('Limit_Overflow', '203.0.113.60'), error => error.status === 429);
});

test('abandoned pending requests are swept after 30 days; approved people are kept', async t => {
	const f = fixture(t, {
		[PERSON_ID]: baseUser({ status: 'pending', email: '', name: 'Old_Request', telegramUsername: 'Old_Request', telegramChatId: null, created: Date.UTC(2026, 0, 1, 12) - 31 * 86400000 }),
		[ADMIN_ID]: baseUser({ id: ADMIN_ID, email: 'owner@example.test', name: 'Owner', telegramUsername: 'Owner_One', telegramChatId: '999', created: Date.UTC(2025, 0, 1) })
	});
	await f.people.requestTelegram('Fresh_Request', '203.0.113.70');
	const people = f.people.list().people;
	assert.equal(people.some(person => person.id === PERSON_ID), false, 'the abandoned pending request is gone');
	assert.equal(people.some(person => person.id === ADMIN_ID), true, 'an approved old account is never swept');
	assert.equal(people.length, 2, 'one pending was swept and one fresh request added alongside the approved owner');
});

test('one Telegram username cannot map to two people when the person signed in by email', async t => {
	const emailPerson = baseUser({ status: 'approved', email: 'collide@example.test', name: 'Collide', loginChannel: 'email', telegramUsername: 'Collide_Name', telegramChatId: null });
	const f = fixture(t, { [PERSON_ID]: emailPerson });
	const pending = await f.people.requestTelegram('collide_name', '203.0.113.80');
	assert.deepEqual(pending, { status: 'pending', method: 'telegram' });
	assert.equal(f.people.list().people.length, 1, 'the existing person is reused, not duplicated');
	assert.equal(f.sent.length, 0);

	const linked = f.people.linkTelegramStart('Collide_Name', { chatId: '8181' });
	assert.equal(linked.ok, true);
	let person = f.people.list().people.find(entry => entry.id === PERSON_ID);
	assert.equal(person.telegramChatId, '8181');
	assert.equal(person.loginChannel, 'telegram');

	const sent = await f.people.requestTelegram('Collide_Name', '203.0.113.81');
	assert.equal(sent.status, 'code-sent');
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].chatId, '8181');
	person = f.people.list().people.find(entry => entry.id === PERSON_ID);
	assert.equal(person.telegramChatId, '8181');
});

test('revoking or evicting a person clears outstanding Telegram sign-in challenges', async t => {
	const f = fixture(t, { [PERSON_ID]: baseUser() });
	const request = await f.people.requestTelegram('Viewer_One', '203.0.113.90');
	assert.equal(request.status, 'code-sent');
	assert.equal(Object.keys(readPeople(f.directory).challenges).length, 1);
	f.people.manage({ id: PERSON_ID, action: 'revoke' });
	assert.equal(Object.keys(readPeople(f.directory).challenges).length, 0, 'the outstanding code is removed with the account');

	const evicted = fixture(t, { [PERSON_ID]: baseUser() });
	await evicted.people.requestTelegram('Viewer_One', '203.0.113.91');
	assert.equal(Object.keys(readPeople(evicted.directory).challenges).length, 1);
	evicted.people.evictPerson(PERSON_ID);
	assert.equal(Object.keys(readPeople(evicted.directory).challenges).length, 0, 'eviction removes the outstanding code too');
});

test('approving a Telegram-only request does not attempt an email', async t => {
	const deliveries = [];
	const f = fixture(t, { [PERSON_ID]: baseUser({ status: 'pending', email: '', telegramUsername: 'New_Viewer', telegramChatId: null }) }, { deliver: async message => { deliveries.push(message); } });
	const result = await f.people.manage({ id: PERSON_ID, action: 'approve' });
	assert.equal(result.approvalEmail, 'not-needed');
	assert.equal(deliveries.length, 0, 'no approval email is attempted without an address');
	assert.equal(f.people.list().people[0].status, 'approved');
	assert.equal(f.people.list().people[0].approvalEmailStatus, 'not-needed');
});

function extract(source, startMarker, endMarker) {
	const start = source.indexOf(startMarker);
	const end = source.indexOf(endMarker, start);
	assert.ok(start >= 0 && end > start, `could not slice ${startMarker}`);
	return source.slice(start, end);
}

function pageFixture() {
	const makeNode = () => ({
		hidden: false, textContent: '', value: '', disabled: false, onclick: null, oninput: null, onsubmit: null, elements: {},
		querySelector() { return this.button ||= { textContent: '', disabled: false }; },
		reset() { this.resetCalled = true; },
		focus() { this.focused = true; }
	});
	const nodes = {};
	const get = selector => (nodes[selector] ||= makeNode());
	const form = get('#telegramLogin'), code = get('#telegramCode');
	form.elements.telegramUsername = makeNode();
	code.elements.code = makeNode();
	const requests = [];
	let reply = { status: 'pending', method: 'telegram' };
	const context = vm.createContext({
		document: { querySelector: get },
		loginForm: { hidden: false },
		authMessage: { textContent: '' },
		location: { replace() {} },
		fetch: async (route, options) => {
			requests.push({ route, body: JSON.parse(options?.body || '{}') });
			return { ok: true, status: 200, json: async () => reply };
		}
	});
	const source = readFileSync(new URL('../public/auth.js', import.meta.url), 'utf8');
	const requestSource = extract(source, 'async function authRequest(', '\n}\n');
	const setupSource = extract(source, 'function setupTelegramLogin(', '\n}\n\nfunction setupEmailLogin');
	vm.runInContext(`${requestSource}\n}\n${setupSource}\n};globalThis.setupTelegramLogin = setupTelegramLogin;`, context);
	context.setupTelegramLogin({ telegram: true, telegramBot: BOT });
	return { context, nodes, form, code, requests, respond: value => { reply = value; } };
}

test('the login page shows the pending request copy and resends the same username', async t => {
	const page = pageFixture();
	assert.equal(page.form.hidden, false);
	assert.equal(page.nodes['#telegramPending'].hidden, true);

	page.form.elements.telegramUsername.value = '@New_Viewer';
	await page.form.onsubmit({ preventDefault() {} });
	assert.equal(page.form.hidden, true);
	assert.equal(page.nodes['#telegramPending'].hidden, false);
	assert.equal(page.nodes['#telegramPendingCopy'].textContent,
		'Request sent. Open @tellybox_login_bot and press Start. The owner will approve your access, then press Send my code.');
	assert.equal(page.nodes['#pendingTelegram'].textContent, '@New_Viewer');
	assert.equal(page.nodes['#telegramCode'].hidden, true);
	assert.equal(page.requests[0].body.telegramUsername, '@New_Viewer');
	assert.doesNotMatch(page.nodes['#telegramPendingCopy'].textContent, /account exists|already registered|was found|no account/i);

	page.respond({ status: 'code-sent', challenge: 'd'.repeat(48), expiresIn: 600 });
	await page.nodes['#sendTelegramCode'].onclick();
	assert.equal(page.requests.length, 2, 'Send my code re-submits the request');
	assert.equal(page.requests[1].body.telegramUsername, '@New_Viewer');
	assert.equal(page.nodes['#telegramPending'].hidden, true);
	assert.equal(page.nodes['#telegramCode'].hidden, false);
	assert.equal(page.context.authMessage.textContent, 'If that username is linked, a code is on its way in Telegram.');

	page.nodes['#changeTelegramUsername'].onclick();
	assert.equal(page.nodes['#telegramPending'].hidden, true);
	assert.equal(page.form.hidden, false);
	assert.equal(page.nodes['#telegramCode'].hidden, true);
	assert.equal(page.context.authMessage.textContent, '');
});

test('the login markup carries the pending panel and its exact copy', () => {
	const html = readFileSync(new URL('../public/login.html', import.meta.url), 'utf8');
	for (const marker of ['id="telegramPending"', 'id="pendingTelegram"', 'id="telegramPendingCopy"', 'id="sendTelegramCode"', 'id="changeTelegramUsername"']) {
		assert.ok(html.includes(marker), marker);
	}
	assert.ok(html.includes('Request sent. Open @tellybox_login_bot and press Start. The owner will approve your access, then press Send my code.'));
	assert.ok(html.includes('>Send my code<'));
	assert.ok(html.includes('>Use another username<'));
});
