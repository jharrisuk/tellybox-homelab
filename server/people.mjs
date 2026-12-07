import path from 'node:path';
import { randomBytes, randomInt, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { jsonStore } from './json-store.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (message, status = 400) => Object.assign(Error(message), { status });
const day = 86400000;
export const capabilityNames = Object.freeze(['live', 'vod', 'local', 'recordings']);
export const allCapabilities = Object.freeze({ live: true, vod: true, local: true, recordings: true });
// Presets are starting points for the admin UI. Family and Adult are both full
// access; Kids keeps the family library but hides recordings; Guest is a
// short-lived streamed-only account with no recordings.
export const accessPresets = Object.freeze({
	family: Object.freeze({ label: 'Family', expiryDays: null, capabilities: Object.freeze({ live: true, vod: true, local: true, recordings: true }) }),
	kids: Object.freeze({ label: 'Kids', expiryDays: null, capabilities: Object.freeze({ live: true, vod: true, local: true, recordings: false }) }),
	guest: Object.freeze({ label: 'Guest', expiryDays: 7, capabilities: Object.freeze({ live: true, vod: true, local: false, recordings: false }) }),
	adult: Object.freeze({ label: 'Adult', expiryDays: null, capabilities: Object.freeze({ live: true, vod: true, local: true, recordings: true }) })
});
export function resolveAccessPreset(name, now = Date.now()) {
	const preset = Object.hasOwn(accessPresets, name) ? accessPresets[name] : null;
	if (!preset) return null;
	return { expiry: preset.expiryDays === null ? null : now + preset.expiryDays * day, capabilities: { ...preset.capabilities } };
}
// Stored capability values are always projected through these helpers. A missing
// or malformed value is treated as allowed, which is the pre-feature behaviour
// and therefore the safe migration default.
export function normalizeCapabilities(value) {
	const result = { ...allCapabilities };
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		for (const name of capabilityNames) if (typeof value[name] === 'boolean') result[name] = value[name];
	}
	return result;
}
export function normalizeExpiry(value) {
	if (value === null || value === undefined || value === '') return null;
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string') {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}
export function normalizeLoginChannel(value) {
	return value === 'telegram' ? 'telegram' : 'email';
}
// Telegram usernames are display text. The chat id is the identity and the
// only address a sign-in code is ever sent to.
export function normalizeTelegramUsername(value) {
	return String(value ?? '').trim().replace(/^@/, '');
}
const telegramUsernamePattern = /^[A-Za-z0-9_]{5,32}$/;
// Link codes are compared without leaking position or length through an early
// exit. Both sides are padded to the same length and compared as bytes; a
// length mismatch is rejected without throwing.
export function linkCodeMatches(stored, supplied) {
	const left = Buffer.from(String(stored ?? '').trim().toUpperCase(), 'utf8');
	const right = Buffer.from(String(supplied ?? '').trim().toUpperCase(), 'utf8');
	if (!left.length || !right.length) return false;
	const size = Math.max(left.length, right.length);
	const a = Buffer.alloc(size), b = Buffer.alloc(size);
	left.copy(a); right.copy(b);
	return left.length === right.length && timingSafeEqual(a, b);
}
// 8 characters from an unambiguous alphabet (no 0/O/1/I). 32^8 is 40 bits,
// short enough to type from a phone and long enough to survive guessing with
// the 15-minute, single-use limit.
const linkAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newLinkCode() {
	const bytes = randomBytes(8);
	let code = '';
	for (const byte of bytes) code += linkAlphabet[byte % linkAlphabet.length];
	return code;
}
export function createPeople(directory, { clock = Date.now, deliver, audit, revoke = () => {}, loginUrl = '/login', ownerEmail = '', ownerPersonId = '', telegramEnabled = () => false, telegramBotUsername = () => '', telegramSend = null, telegramLinkTtl = 15 * 60000, telegramLatencyFloor = 30 } = {}) {
	const store = jsonStore(path.join(directory, 'people.json'), { users: {}, sessions: {}, devices: {}, challenges: {}, secret: randomBytes(32).toString('hex') });
	const config = jsonStore(path.join(directory, 'email.json'), { enabled: false, key: '', from: '' });
	const buckets = new Map();
	store.get().localBrowsers ||= {};
	const expired = user => user?.expiry !== null && user?.expiry !== undefined && Number.isFinite(user.expiry) && user.expiry < clock();
	function migrate() {
		const state = store.get();
		let changed = false;
		for (const user of Object.values(state.users || {})) {
			for (const [key, fallback] of [['telegramChatId', null], ['telegramUsername', ''], ['telegramLinkCode', null], ['telegramLinkExpires', null]]) {
				if (!Object.hasOwn(user, key)) { user[key] = fallback; changed = true; }
			}
			if (!Object.hasOwn(user, 'expiry')) { user.expiry = null; changed = true; }
			else {
				const expiry = normalizeExpiry(user.expiry);
				if (expiry !== user.expiry) { user.expiry = expiry; changed = true; }
			}
			if (!user.capabilities || typeof user.capabilities !== 'object' || Array.isArray(user.capabilities)) { user.capabilities = { ...allCapabilities }; changed = true; }
			else {
				const capabilities = normalizeCapabilities(user.capabilities);
				if (capabilityNames.some(name => capabilities[name] !== user.capabilities[name]) || Object.keys(user.capabilities).length !== capabilityNames.length) {
					user.capabilities = capabilities; changed = true;
				}
			}
			if (!['email', 'telegram'].includes(user.loginChannel)) { user.loginChannel = 'email'; changed = true; }
		}
		if (changed) store.save();
	}
	migrate();
	function access(id) {
		const user = store.get().users[id];
		if (!user) return null;
		return {
			personId: user.id, personName: user.name, status: user.status,
			expiry: normalizeExpiry(user.expiry), capabilities: normalizeCapabilities(user.capabilities),
			loginChannel: normalizeLoginChannel(user.loginChannel), expired: expired(user)
		};
	}
	function localBrowser(token) {
		return /^[a-f0-9]{64}$/.test(token || '') ? store.get().localBrowsers[hash(token)] || null : null;
	}
	function browserPerson(token) {
		const browser = localBrowser(token), user = browser && store.get().users[browser.personId];
		return user?.status === 'approved' ? { personId: user.id, personName: user.name } : null;
	}
	function registerBrowser(token, agent) {
		let browser = localBrowser(token);
		if (!browser) {
			if (Object.keys(store.get().localBrowsers).length >= 500) return null;
			token = randomBytes(32).toString('hex');
			browser = { id: randomBytes(16).toString('hex'), name: 'Home browser', browser: String(agent || 'Browser').slice(0,240), created: clock(), lastSeen: clock() };
			store.get().localBrowsers[hash(token)] = browser; store.save();
		} else if (clock() - browser.lastSeen > 300000) { browser.lastSeen = clock(); store.save(); }
		return { token, browser };
	}
	function manageBrowser({ id, action, name, personId }) {
		const entry = Object.entries(store.get().localBrowsers).find(([,b]) => b.id === id);
		if (!entry) throw fail('Browser not found.',404);
		const [key, browser] = entry;
		if (action === 'remove') delete store.get().localBrowsers[key];
		else if (action === 'link' && (!personId || store.get().users[personId]?.status === 'approved')) browser.personId = personId || '';
		else if (action === 'rename' && typeof name === 'string' && name.trim().length >= 2 && name.length <= 80 && !/[\x00-\x1f]/.test(name)) browser.name = name.trim();
		else throw fail('Choose an approved person or a valid browser name.');
		store.save(); return {ok:true};
	}
	const notifications = new Map();
	async function sendEmail(message, id) {
		if (deliver) return deliver(message);
		const response = await fetch('https://api.resend.com/emails', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
			headers: { Authorization: 'Bearer ' + config.get().key, 'Content-Type': 'application/json', 'Idempotency-Key': id },
			body: JSON.stringify({ from: 'Tellybox <' + config.get().from + '>', to: [message.email], subject: message.subject, text: message.text }) });
		if (!response.ok) throw Error('Delivery failed');
	}
	function notifyApproval(user) {
		if (user.approvalEmailStatus === 'sent') return { ok: true, approvalEmail: 'sent' };
		// A Telegram-only requester has no address to write to. Approval still
		// succeeds; there is simply no approval email to send.
		if (!String(user.email || '').trim()) {
			user.approvalEmailStatus = 'not-needed'; store.save();
			return { ok: true, approvalEmail: 'not-needed' };
		}
		const notice = user.approvalNotice;
		if (notifications.has(notice)) return notifications.get(notice);
		user.approvalEmailStatus = 'sending'; store.save();
		const task = (async () => {
			let status = 'sent';
			try {
				await sendEmail({ type: 'approval', email: user.email, subject: 'You can now watch Tellybox',
					text: `Your Tellybox access has been approved.\n\nOpen ${loginUrl} and enter your email address to receive a sign-in code.\n\nEnjoy watching!` }, notice);
			} catch { status = 'failed'; }
			if (store.get().users[user.id] === user && user.status === 'approved' && user.approvalNotice === notice) {
				user.approvalEmailStatus = status; store.save();
			}
			return { ok: true, approvalEmail: status };
		})();
		notifications.set(notice, task);
		return task.finally(() => notifications.delete(notice));
	}
	// Non-throwing limiter for keys whose existence must stay private. A caller
	// that would be limited simply stops sending, and the generic response is
	// unchanged, so a rate limit never reveals whether an account exists.
	function spend(key, count, window) {
		for (const [k, b] of buckets) if (b.until < clock()) buckets.delete(k);
		if (buckets.size > 2000) return false;
		const b = buckets.get(key) || { count: 0, until: clock() + window };
		buckets.set(key, b);
		return ++b.count <= count;
	}
	function throttle(key, count, window) {
		for (const [k, b] of buckets) if (b.until < clock()) buckets.delete(k);
		if (buckets.size > 2000) throw fail('Please try again later.', 429);
		const b = buckets.get(key) || { count: 0, until: clock() + window };
		buckets.set(key, b); if (++b.count > count) throw fail('Please wait before trying again.', 429);
	}
	function status() { return { enabled: config.get().enabled, configured: Boolean(config.get().key && config.get().from), from: config.get().from }; }
	function configure(body) {
		const c = config.get();
		if (typeof body.enabled !== 'boolean') throw fail('Choose whether email sign-in is enabled.');
		if (body.key && (typeof body.key !== 'string' || !/^re_[A-Za-z0-9_-]{10,200}$/.test(body.key))) throw fail('Enter a valid Resend key.');
		if (typeof body.from !== 'string' || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(body.from) || body.from.length > 200 || /@resend\.dev$/i.test(body.from)) throw fail('Use a sender on your verified domain.');
		if (body.enabled && !(body.key || c.key)) throw fail('Add the Resend key first.');
		Object.assign(c, { enabled: body.enabled, from: body.from, key: body.key || c.key }); config.save();
		return status();
	}
	function clean() {
		const state = store.get();
		let changed = false;
		for (const [id, c] of Object.entries(state.challenges)) if (c.expires < clock()) { delete state.challenges[id]; changed = true; }
		for (const [id, s] of Object.entries(state.sessions)) if (s.expires < clock()) { delete state.sessions[id]; changed = true; }
		// Abandoned requests must not hold the 1000-person cap open forever. Only
		// pending people older than 30 days are swept; approved accounts are never
		// touched, however old they are.
		for (const [id, user] of Object.entries(state.users)) {
			if (user.status !== 'pending' || !Number.isFinite(user.created) || clock() - user.created <= 30 * day) continue;
			for (const [key, challenge] of Object.entries(state.challenges)) if (challenge.channel === 'telegram' && challenge.personId === id) delete state.challenges[key];
			delete state.users[id];
			changed = true;
		}
		if (changed) store.save();
	}
	function clearTelegramChallenges(personId) {
		const state = store.get();
		let changed = false;
		for (const [id, c] of Object.entries(state.challenges)) {
			if (c.channel === 'telegram' && c.personId === personId) { delete state.challenges[id]; changed = true; }
		}
		if (changed) store.save();
	}
	function signature(id, code) { return createHmac('sha256', store.get().secret).update(id + ':' + code).digest('hex'); }
	async function requestEmail(email, ip, identity = { ip }) {
		if (!status().enabled) throw fail('Email sign-in is not enabled yet.', 503);
		if (typeof email !== 'string' || email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) throw fail('Enter your email address.');
		email = email.trim().toLowerCase();
		throttle('ip:' + ip, 8, 15 * 60000);
		clean(); const state = store.get();
		let user = Object.values(state.users).find(u => u.email === email);
		if (!user) {
			if (Object.keys(state.users).length >= 1000) throw fail('Please contact the owner.', 503);
			// Email and Telegram each keep their own daily request budget (200
			// each), so a flood on one channel cannot exhaust the other.
			throttle('new-requests-email', 200, day);
			user = { id: randomBytes(16).toString('hex'), email, name: email, status: 'pending', created: clock(),
				expiry: null, capabilities: { ...allCapabilities }, loginChannel: 'email',
				telegramChatId: null, telegramUsername: '', telegramLinkCode: null, telegramLinkExpires: null };
			state.users[user.id] = user; store.save();
			audit?.record('person_requested', identity, { personId: user.id, personName: user.name });
		}
		if (user.status === 'revoked') throw fail('Access is unavailable. Contact the owner.', 403);
		if (expired(user)) {
			audit?.record('login_blocked_expired', identity, { personId: user.id, personName: user.name });
			throw Object.assign(fail('This account has expired.', 403), { code: 'ACCOUNT_EXPIRED' });
		}
		if (user.status !== 'approved') return { status: 'pending' };
		throttle('email:' + hash(email), 3, 15 * 60000); throttle('all', 80, day);
		for (const [id, c] of Object.entries(state.challenges)) if (c.email === email) delete state.challenges[id];
		const id = randomBytes(24).toString('hex'), code = String(randomInt(10000000, 100000000));
		state.challenges[id] = { email, hash: signature(id, code), expires: clock() + 10 * 60000, attempts: 0 }; store.save();
		try {
			await sendEmail({ type: 'code', email, code, subject: 'Your Tellybox sign-in code', text: `Your Tellybox code is ${code}.\n\nIt expires in 10 minutes. If you did not request this, ignore this email.` }, id);
		} catch { delete state.challenges[id]; store.save(); throw fail('We could not send the code. Please try again later.', 503); }
		return { status: 'code-sent', challenge: id, expiresIn: 600 };
	}
	// Telegram sign-in. Unknown usernames and approved people without a linked
	// chat (before their Start step) both answer with the identical pending
	// shape, so the reply cannot distinguish "no account" from "waiting for
	// Start". Revoked and expired usernames keep the generic code-sent shape and
	// nothing is sent. Both branches are rate-limited by IP and by a per-channel
	// daily cap; the pending/code-sent parity with email is accepted so Telegram
	// gets the same onboarding as an unknown email address.
	async function deliverTelegramCode({ id, chatId: target, text, identity, personId, personName }) {
		try {
			if (!telegramSend) throw Error('Telegram delivery is not configured.');
			await telegramSend({ chatId: target, text });
		} catch {
			const state = store.get();
			if (Object.hasOwn(state.challenges, id)) { delete state.challenges[id]; store.save(); }
			audit?.record('login_send_failed', { ...identity, personId, personName }, { method: 'telegram', reason: 'Telegram delivery failed' });
		}
	}
	async function requestTelegramOnce(identifier, ip, identity) {
		if (!telegramEnabled()) throw fail('Telegram sign-in is not enabled yet.', 503);
		const username = normalizeTelegramUsername(identifier);
		const generic = () => ({ status: 'code-sent', challenge: randomBytes(24).toString('hex'), expiresIn: 600 });
		const pending = () => ({ status: 'pending', method: 'telegram' });
		throttle('tg-ip:' + (identity?.ip || ip), 8, 15 * 60000);
		if (!telegramUsernamePattern.test(username)) return generic();
		clean();
		const state = store.get();
		const wanted = username.toLowerCase();
		const candidates = Object.values(state.users).filter(u => normalizeTelegramUsername(u.telegramUsername).toLowerCase() === wanted);
		// Resolve a username to one person whatever channel they prefer, so one
		// Telegram handle can never map to two people. A Telegram login account
		// wins, then any pending request, then an approved account that has not
		// linked a chat yet.
		const user = candidates.find(u => normalizeLoginChannel(u.loginChannel) === 'telegram')
			|| candidates.find(u => u.status === 'pending')
			|| candidates.find(u => u.status === 'approved')
			|| null;
		// An unknown username follows the same onboarding path as an unknown email:
		// one pending person, its own daily request budget and the shared directory
		// cap. The reply carries no person id, chat id or challenge.
		if (!user) {
			if (Object.keys(state.users).length >= 1000) throw fail('Please contact the owner.', 503);
			throttle('new-requests-telegram', 200, day);
			const person = {
				id: randomBytes(16).toString('hex'), email: '', name: username, status: 'pending', created: clock(),
				expiry: null, capabilities: { ...allCapabilities }, loginChannel: 'telegram',
				telegramChatId: null, telegramUsername: username, telegramLinkCode: null, telegramLinkExpires: null
			};
			state.users[person.id] = person; store.save();
			audit?.record('person_requested', identity, { personId: person.id, personName: person.name });
			return pending();
		}
		if (user.status === 'revoked') {
			audit?.record('login_failed', { ...identity, personId: user.id, personName: user.name }, { method: 'telegram', reason: 'Telegram account blocked' });
			return generic();
		}
		if (expired(user)) {
			audit?.record('login_blocked_expired', { ...identity, personId: user.id, personName: user.name }, { channel: 'telegram' });
			return generic();
		}
		// A pending request, before or after its Start step, always answers the same
		// way. Asking again never creates a duplicate person.
		if (user.status !== 'approved') return pending();
		// An approved person without a chat id gets the same pending reply as an
		// unknown username, so the page just asks them to press Start.
		if (!user.telegramChatId) return pending();
		// Per-chat limit is silent: exceeding it must not look different from a
		// username that has no account. The per-IP limit above is shared by both.
		if (!spend('tg-chat:' + hash(String(user.telegramChatId)), 3, 15 * 60000)) return generic();
		for (const [id, c] of Object.entries(state.challenges)) if (c.channel === 'telegram' && c.personId === user.id) delete state.challenges[id];
		const id = randomBytes(24).toString('hex'), code = String(randomInt(10000000, 100000000));
		state.challenges[id] = { channel: 'telegram', personId: user.id, chatId: String(user.telegramChatId), hash: signature(id, code), expires: clock() + 10 * 60000, attempts: 0 };
		store.save();
		// The response is built before delivery starts and is never allowed to
		// depend on it. Delivery runs detached; a failure removes the challenge
		// and is audited, but the caller still sees the same generic reply.
		const response = { status: 'code-sent', challenge: id, expiresIn: 600 };
		void deliverTelegramCode({
			id,
			chatId: String(user.telegramChatId),
			text: `Your Tellybox sign-in code is ${code}.\n\nIt expires in 10 minutes. If you did not request this, ignore this message.`,
			identity, personId: user.id, personName: user.name
		});
		return response;
	}
	async function requestTelegram(identifier, ip, identity = { ip }) {
		// A constant floor keeps a fast store lookup (unknown username) and a
		// slower linked-account lookup from being distinguishable by latency.
		const started = Date.now();
		try { return await requestTelegramOnce(identifier, ip, identity); }
		finally {
			const remaining = Number(telegramLatencyFloor) - (Date.now() - started);
			if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
		}
	}
	// One entry point for the login form: an email address or a Telegram
	// username, case-insensitive and with an optional leading "@".
	function request(identifier, ip, identity = { ip }) {
		const text = typeof identifier === 'string' ? identifier.trim() : identifier;
		if (typeof text === 'string' && !text.includes('@') && telegramUsernamePattern.test(text)) return requestTelegram(text, ip, identity);
		if (typeof text === 'string' && text.startsWith('@') && telegramUsernamePattern.test(normalizeTelegramUsername(text))) return requestTelegram(text, ip, identity);
		return requestEmail(text, ip, identity);
	}
	function consumeTelegramLink(rawCode, from = {}, actor = {}) {
		if (!telegramEnabled()) return { ok: false, reason: 'disabled' };
		const wanted = String(rawCode ?? '').trim().toUpperCase();
		const self = { ip: actor.ip || 'telegram', browser: actor.browser || 'Telegram login bot' };
		const state = store.get();
		const entry = Object.entries(state.users).find(([, user]) => linkCodeMatches(user.telegramLinkCode, wanted));
		const reject = reason => {
			const user = entry?.[1];
			audit?.record('telegram_link_rejected', { ...self, ...(user ? { personId: user.id, personName: user.name } : {}) }, {
				reason,
				...(user ? { targetPersonId: user.id, targetPersonName: user.name } : {}),
				telegramUsername: normalizeTelegramUsername(from.username).slice(0, 32)
			});
			return { ok: false, reason };
		};
		if (!/^[A-Z0-9]{8}$/.test(wanted) || !entry) return reject('unknown');
		const [, user] = entry;
		if (!(Number(user.telegramLinkExpires) > clock())) {
			user.telegramLinkCode = null; user.telegramLinkExpires = null; store.save();
			return reject('expired');
		}
		if (user.status === 'revoked') return reject('revoked');
		if (expired(user)) {
			audit?.record('login_blocked_expired', { ...self, personId: user.id, personName: user.name }, { channel: 'telegram' });
			return reject('account-expired');
		}
		if (user.status !== 'approved') return reject('not-approved');
		const chat = String(from.chatId ?? '').trim();
		if (!/^-?\d{1,32}$/.test(chat)) return reject('chat');
		user.telegramChatId = chat;
		user.telegramUsername = normalizeTelegramUsername(from.username).slice(0, 32);
		user.telegramLinkCode = null;
		user.telegramLinkExpires = null;
		// Linking chooses the preferred channel; it never changes roles or access.
		user.loginChannel = 'telegram';
		clearTelegramChallenges(user.id);
		store.save();
		audit?.record('telegram_linked', { ...self, personId: user.id, personName: user.name }, {
			targetPersonId: user.id, targetPersonName: user.name,
			telegramUsername: user.telegramUsername, method: 'telegram'
		});
		return { ok: true, personId: user.id, personName: user.name };
	}
	// The bot's bare /start is the second onboarding step. It attaches the chat
	// that codes are delivered to, but only to a username that already has a
	// person. /start by itself never creates an account.
	function linkTelegramStart(identifier, from = {}, actor = {}) {
		if (!telegramEnabled()) return { ok: false, reason: 'disabled' };
		const username = normalizeTelegramUsername(identifier ?? from.username);
		if (!telegramUsernamePattern.test(username)) return { ok: false, reason: 'unknown' };
		const chat = String(from.chatId ?? '').trim();
		if (!/^-?\d{1,32}$/.test(chat)) return { ok: false, reason: 'chat' };
		clean();
		const state = store.get();
		const wanted = username.toLowerCase();
		const self = { ip: actor.ip || 'telegram', browser: actor.browser || 'Telegram login bot' };
		const candidates = Object.values(state.users).filter(u => normalizeTelegramUsername(u.telegramUsername).toLowerCase() === wanted);
		const user = candidates.find(u => normalizeLoginChannel(u.loginChannel) === 'telegram' && !u.telegramChatId)
			|| candidates.find(u => u.status === 'pending' && !u.telegramChatId)
			|| candidates.find(u => u.status === 'approved' && !u.telegramChatId)
			|| candidates.find(u => normalizeLoginChannel(u.loginChannel) === 'telegram' && String(u.telegramChatId) === chat)
			|| null;
		if (!user) return { ok: false, reason: 'unknown' };
		if (user.status === 'revoked') {
			audit?.record('login_failed', { ...self, personId: user.id, personName: user.name }, { method: 'telegram', reason: 'Telegram account blocked' });
			return { ok: false, reason: 'unknown' };
		}
		if (expired(user)) {
			audit?.record('login_blocked_expired', { ...self, personId: user.id, personName: user.name }, { channel: 'telegram' });
			return { ok: false, reason: 'unknown' };
		}
		if (user.telegramChatId) return { ok: true, status: user.status, alreadyLinked: true, username: user.telegramUsername };
		user.telegramChatId = chat;
		user.telegramUsername = username.slice(0, 32);
		user.telegramLinkCode = null;
		user.telegramLinkExpires = null;
		user.loginChannel = 'telegram';
		clearTelegramChallenges(user.id);
		store.save();
		audit?.record('person_telegram_linked', { ...self, personId: user.id, personName: user.name }, {
			targetPersonId: user.id, targetPersonName: user.name, telegramUsername: user.telegramUsername, method: 'telegram'
		});
		return { ok: true, status: user.status, newlyLinked: true, username: user.telegramUsername };
	}
	function unlinkTelegramChat(rawChatId, actor = {}) {
		const chat = String(rawChatId ?? '').trim();
		if (!/^-?\d{1,32}$/.test(chat)) return { ok: false, linked: false };
		const state = store.get();
		const user = Object.values(state.users).find(candidate => String(candidate.telegramChatId ?? '') === chat);
		if (!user) return { ok: false, linked: false };
		const before = historySnapshot(user);
		user.telegramChatId = null;
		user.telegramUsername = '';
		user.telegramLinkCode = null;
		user.telegramLinkExpires = null;
		if (user.loginChannel === 'telegram') user.loginChannel = 'email';
		clearTelegramChallenges(user.id);
		store.save();
		const self = { ip: actor.ip || 'telegram', browser: actor.browser || 'Telegram login bot', personId: user.id, personName: user.name };
		audit?.record('telegram_unlinked', self, { targetPersonId: user.id, targetPersonName: user.name, before, after: historySnapshot(user), method: 'telegram' });
		return { ok: true, linked: true, personId: user.id, personName: user.name };
	}
	function verify({ challenge, code, remember }, identity) {
		if (!status().enabled && !telegramEnabled()) throw fail('Sign-in is not enabled.', 403);
		// One neutral failure for a missing, expired, exhausted or incorrect code.
		// Telegram returns a fake challenge for unknown accounts, so any difference
		// here would tell an attacker whether the account exists.
		const verifyFailure = 'That code is not correct or has expired. Request another.';
		throttle('verify:' + identity.ip, 30, 15 * 60000);
		const state = store.get(), c = /^[a-f0-9]{48}$/.test(challenge || '') && Object.hasOwn(state.challenges, challenge) ? state.challenges[challenge] : null;
		// Always do one HMAC and one constant-time compare, even for a fake or
		// missing challenge. A real challenge also saves the attempt counter; the
		// route adds a constant latency floor to cover that store write. This is
		// what stops the verify response from confirming that an account exists.
		const supplied = Buffer.from(signature(String(challenge || ''), code), 'hex');
		const expected = c ? Buffer.from(c.hash, 'hex') : Buffer.alloc(32);
		const matches = supplied.length === expected.length && timingSafeEqual(supplied, expected);
		const knownChannel = c ? (c.channel === 'telegram' ? 'telegram' : 'email') : '';
		if (!c || c.expires <= clock() || c.attempts >= 5) throw Object.assign(fail(verifyFailure, 401), knownChannel ? { channel: knownChannel } : {});
		c.attempts++; store.save();
		if (!/^\d{8}$/.test(String(code)) || !matches) throw Object.assign(fail(verifyFailure, 401), { channel: c.channel === 'telegram' ? 'telegram' : 'email' });
		const channel = c.channel === 'telegram' ? 'telegram' : 'email';
		const user = channel === 'telegram'
			? (/^[a-f0-9]{32}$/.test(c.personId || '') && Object.hasOwn(state.users, c.personId) ? state.users[c.personId] : null)
			: Object.values(state.users).find(u => u.email === c.email);
		// A code is bound to the chat that requested it. Unlinking or moving the
		// link between request and verify invalidates the outstanding code.
		if (channel === 'telegram' && (!user || !user.telegramChatId || String(user.telegramChatId) !== String(c.chatId || ''))) {
			delete state.challenges[challenge]; store.save();
			throw Object.assign(fail(verifyFailure, 401), { channel: 'telegram' });
		}
		if (user && expired(user)) {
			delete state.challenges[challenge]; store.save();
			audit?.record('login_blocked_expired', identity, { personId: user.id, personName: user.name, channel });
			throw Object.assign(fail('This account has expired.', 403), { code: 'ACCOUNT_EXPIRED', channel });
		}
		delete state.challenges[challenge];
		if (!user || user.status !== 'approved') { store.save(); throw Object.assign(fail(channel === 'telegram' ? 'That Telegram account is not approved for Tellybox.' : 'This email needs the owner’s approval before signing in.', 403), { channel }); }
		clean();
		const prior = Object.entries(state.sessions).filter(([, s]) => s.personId === user.id);
		for (const [key] of prior.slice(0, Math.max(0, prior.length - 19))) { delete state.sessions[key]; revoke('email:' + key); }
		const token = randomBytes(32).toString('hex'), expires = clock() + (remember === true ? 30 * day : day);
		state.sessions[hash(token)] = { id: randomBytes(16).toString('hex'), personId: user.id, expires, created: clock(), ip: identity.ip, browser: identity.browser, channel };
		store.save();
		if (user.status === 'approved') audit?.record('login_success', { ...identity, personId: user.id, personName: user.name }, { channel, method: channel });
		return { token, expires, status: user.status, name: user.name };
	}
	function session(token, approved = true) {
		if ((!config.get().enabled && !telegramEnabled()) || !/^[a-f0-9]{64}$/.test(token || '')) return null;
		const s = store.get().sessions[hash(token)], user = s && store.get().users[s.personId];
		return s && s.expires > clock() && user && user.status !== 'revoked' && (!approved || user.status === 'approved') ? { ...s, personName: user.name, status: user.status, owner: 'email:' + hash(token) } : null;
	}
	function end(token) { const key = hash(token || ''); delete store.get().sessions[key]; store.save(); revoke('email:' + key); }
	function parseExpiry(value) {
		if (value === null) return null;
		if (typeof value === 'number' && Number.isFinite(value)) return value;
		if (typeof value === 'string' && value.trim()) {
			const parsed = Date.parse(value);
			if (Number.isFinite(parsed)) return parsed;
		}
		throw fail('Choose a valid expiry date or "never".');
	}
	function parseCapabilities(value, current) {
		if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Choose which features are allowed.');
		const next = normalizeCapabilities(current);
		let found = false;
		for (const name of capabilityNames) {
			if (!Object.hasOwn(value, name)) continue;
			if (typeof value[name] !== 'boolean') throw fail('Feature permissions must be on or off.');
			next[name] = value[name]; found = true;
		}
		if (!found) throw fail('Choose which features are allowed.');
		return next;
	}
	function historySnapshot(user) {
		return {
			name: user.name,
			status: user.status,
			expiry: normalizeExpiry(user.expiry),
			capabilities: normalizeCapabilities(user.capabilities),
			loginChannel: normalizeLoginChannel(user.loginChannel),
			telegramUsername: user.telegramUsername || '',
			telegramLinked: Boolean(user.telegramChatId)
		};
	}
	function historyType(action) {
		if (action === 'access') return 'person_access_changed';
		if (action === 'preset') return 'person_preset_applied';
		if (action === 'expiry') return 'person_expiry_changed';
		if (action === 'capabilities') return 'person_capabilities_changed';
		if (action === 'device') return 'person_device_linked';
		if (action === 'unlink') return 'person_device_unlinked';
		if (action === 'telegram') return 'person_telegram_changed';
		if (action === 'approve') return 'person_approved';
		if (action === 'revoke') return 'person_revoked';
		if (action === 'remove') return 'person_removed';
		if (action === 'rename') return 'person_renamed';
		return 'person_' + String(action || 'change').replace(/-/g, '_');
	}
	function auditChange(action, actor, target, before, after, extra = {}) {
		if (!target) return;
		audit?.record(historyType(action), actor || {}, {
			action,
			targetPersonId: target.id || '',
			targetPersonName: (after?.name ?? before?.name) || target.name || '',
			targetEmail: target.email || '',
			...(before !== undefined ? { before } : {}),
			...(after !== undefined ? { after } : {}),
			...extra
		});
	}
	function manage(body = {}, actor = {}) {
		const { id, action, name, deviceId } = body;
		if (action === 'unlink' && /^[a-f0-9]{32}$/.test(deviceId || '')) {
			const previous = store.get().devices[deviceId];
			const target = previous ? store.get().users[previous] : null;
			delete store.get().devices[deviceId]; store.save();
			if (target) auditChange('unlink', actor, target, historySnapshot(target), historySnapshot(target), { targetDeviceId: deviceId, previousPersonId: previous, ...(body.method ? { method: body.method } : {}) });
			return { ok: true };
		}
		const user = /^[a-f0-9]{32}$/.test(id || '') && Object.hasOwn(store.get().users, id) ? store.get().users[id] : null; if (!user) throw fail('Person not found.', 404);
		const before = historySnapshot(user);
		if (action === 'approve') {
			const cleared = expired(user);
			if (user.status === 'approved') {
				if (!cleared) return { ok: true, approvalEmail: user.approvalEmailStatus || 'not-sent' };
				// Approving an expired account must not leave the person blocked
				// while the email says they can watch. Clearing the past date makes
				// the approval and the email agree.
				user.expiry = null; store.save();
				auditChange('approve', actor, user, before, historySnapshot(user), { expiryCleared: true });
				return { ok: true, approvalEmail: user.approvalEmailStatus || 'not-sent', expiryCleared: true };
			}
			if (cleared) user.expiry = null;
			user.status = 'approved'; user.approvalNotice = 'approval-' + randomBytes(24).toString('hex');
			user.approvalEmailStatus = 'sending'; store.save();
			auditChange('approve', actor, user, before, historySnapshot(user), cleared ? { expiryCleared: true } : {});
			const task = notifyApproval(user);
			return cleared ? task.then(result => ({ ...result, expiryCleared: true })) : task;
		} else if (action === 'notify-approval' && user.status === 'approved' && user.approvalNotice) {
			auditChange('notify-approval', actor, user, before, historySnapshot(user));
			return notifyApproval(user);
		} else if (action === 'revoke' || action === 'remove') {
			user.status = 'revoked';
			for (const [key, c] of Object.entries(store.get().challenges)) if (c.email === user.email) delete store.get().challenges[key];
			clearTelegramChallenges(id);
			for (const [key, s] of Object.entries(store.get().sessions)) if (s.personId === id) { delete store.get().sessions[key]; revoke('email:' + key); }
			if (action === 'remove') {
				for (const [device, person] of Object.entries(store.get().devices)) if (person === id) delete store.get().devices[device];
				for (const browser of Object.values(store.get().localBrowsers)) if (browser.personId === id) delete browser.personId;
				delete store.get().users[id];
				auditChange('remove', actor, user, before, null);
			} else auditChange('revoke', actor, user, before, historySnapshot(user));
		} else if (action === 'rename' && typeof name === 'string' && name.trim().length >= 2 && name.length <= 80 && !/[\x00-\x1f]/.test(name)) {
			user.name = name.trim();
			auditChange('rename', actor, user, before, historySnapshot(user));
		} else if (action === 'device' && /^[a-f0-9]{32}$/.test(deviceId || '')) {
			const previous = store.get().devices[deviceId] || '';
			store.get().devices[deviceId] = id;
			auditChange('device', actor, user, historySnapshot(user), historySnapshot(user), { targetDeviceId: deviceId, previousPersonId: previous, linkedPersonId: id });
		} else if (action === 'expiry') {
			if (!Object.hasOwn(body, 'expiry')) throw fail('Choose an expiry date or "never".');
			user.expiry = parseExpiry(body.expiry);
			auditChange('expiry', actor, user, before, historySnapshot(user));
		} else if (action === 'capabilities') {
			user.capabilities = parseCapabilities(body.capabilities, user.capabilities);
			auditChange('capabilities', actor, user, before, historySnapshot(user));
		} else if (action === 'preset' || action === 'access') {
			// `preset` applies one of the named access profiles. `access` is the
			// combined form used by the admin dialog: an optional preset, then any
			// explicit expiry/capability overrides.
			let nextExpiry = user.expiry, nextCapabilities = normalizeCapabilities(user.capabilities);
			if (body.preset !== undefined) {
				const preset = resolveAccessPreset(body.preset, clock());
				if (!preset) throw fail('Choose a valid access preset.');
				nextExpiry = preset.expiry; nextCapabilities = preset.capabilities;
			} else if (action === 'preset') throw fail('Choose a valid access preset.');
			if (action === 'access') {
				if (Object.hasOwn(body, 'expiry')) nextExpiry = parseExpiry(body.expiry);
				if (Object.hasOwn(body, 'capabilities')) nextCapabilities = parseCapabilities(body.capabilities, nextCapabilities);
			}
			user.expiry = nextExpiry; user.capabilities = nextCapabilities;
			auditChange(action, actor, user, before, historySnapshot(user), body.preset !== undefined ? { preset: body.preset } : {});
		} else if (action === 'telegram') {
			// Schema groundwork for the separate Telegram link flow. The bridge is
			// the only caller that may set a chat id; this validates whatever it sends.
			if (Object.hasOwn(body, 'telegramUsername')) {
				const username = String(body.telegramUsername ?? '').trim().replace(/^@/, '');
				if (username && !/^[A-Za-z0-9_]{5,32}$/.test(username)) throw fail('Enter a valid Telegram username.');
				user.telegramUsername = username;
			}
			if (Object.hasOwn(body, 'telegramChatId')) {
				const chatId = body.telegramChatId;
				if (chatId !== null && (typeof chatId !== 'string' || !/^-?\d{1,32}$/.test(chatId))) throw fail('Enter a valid Telegram chat ID.');
				user.telegramChatId = chatId;
			}
			if (Object.hasOwn(body, 'loginChannel')) {
				if (!['email', 'telegram'].includes(body.loginChannel)) throw fail('Choose email or Telegram sign-in.');
				user.loginChannel = body.loginChannel;
			}
			auditChange('telegram', actor, user, before, historySnapshot(user));
		} else if (action === 'telegram-link') {
			if (!telegramEnabled()) throw fail('Telegram sign-in is not enabled yet. Ask the owner to configure the login bot.', 503);
			if (user.status === 'revoked') throw fail('Access is unavailable. Contact the owner.', 403);
			if (expired(user)) {
				audit?.record('login_blocked_expired', actor, { personId: user.id, personName: user.name, channel: 'telegram' });
				throw Object.assign(fail('This account has expired.', 403), { code: 'ACCOUNT_EXPIRED' });
			}
			const bot = normalizeTelegramUsername(telegramBotUsername());
			if (!telegramUsernamePattern.test(bot)) throw fail('Telegram sign-in is starting. Try again shortly.', 503);
			const code = newLinkCode();
			user.telegramLinkCode = code;
			user.telegramLinkExpires = clock() + telegramLinkTtl;
			clearTelegramChallenges(user.id);
			store.save();
			auditChange('telegram-link', actor, user, before, historySnapshot(user), { expires: user.telegramLinkExpires });
			return { code, url: `https://t.me/${bot}?start=${code}`, expires: user.telegramLinkExpires };
		} else if (action === 'telegram-unlink') {
			user.telegramChatId = null;
			user.telegramUsername = '';
			user.telegramLinkCode = null;
			user.telegramLinkExpires = null;
			if (user.loginChannel === 'telegram') user.loginChannel = 'email';
			clearTelegramChallenges(user.id);
			store.save();
			audit?.record('telegram_unlinked', actor, { targetPersonId: user.id, targetPersonName: user.name, before, after: historySnapshot(user), method: 'admin' });
			return { ok: true };
		}
		else throw fail('Choose a valid action.');
		store.save(); return { ok: true };
	}
	function evictPerson(personId) {
		const state = store.get(), user = state.users[personId];
		if (!user) return 0;
		let count = 0;
		for (const [key, session] of Object.entries(state.sessions)) {
			if (session.personId !== personId) continue;
			delete state.sessions[key]; revoke('email:' + key); count++;
		}
		for (const [key, challenge] of Object.entries(state.challenges)) if (challenge.email === user.email) delete state.challenges[key];
		clearTelegramChallenges(personId);
		store.save(); return count;
	}
	function publicUser(user) {
		// A live read-only view: callers keep the established ability to hold a
		// list entry and see later manage() mutations, while computed fields are
		// projected without being written back into people.json.
		const view = {};
		const keys = new Set(Object.keys(user));
		// These are added by approval after a caller may already hold a list view.
		for (const key of ['approvalNotice', 'approvalEmailStatus']) keys.add(key);
		for (const key of keys) Object.defineProperty(view, key, { enumerable: true, configurable: true, get: () => user[key] });
		// A live link code is a credential. It is returned once by the action that
		// mints it, never by the directory listing; the boolean lets the admin UI
		// show that a code is waiting without leaking it.
		Object.defineProperty(view, 'telegramLinkCode', { enumerable: true, configurable: true, get: () => null });
		Object.defineProperty(view, 'telegramLinkPending', { enumerable: true, configurable: true, get: () => Boolean(user.telegramLinkCode) });
		for (const [key, read] of [['expiry', () => normalizeExpiry(user.expiry)], ['capabilities', () => normalizeCapabilities(user.capabilities)],
			['loginChannel', () => normalizeLoginChannel(user.loginChannel)], ['expired', () => expired(user)]]) {
			Object.defineProperty(view, key, { enumerable: true, configurable: true, get: read });
		}
		return view;
	}
	// The installation owner keeps an explicit identity-based exemption from the
	// app-link role requirement. It never widens to "any local person": only the
	// configured owner email/person id (or an explicit per-user owner flag) wins.
	// The sender email configured for email sign-in is the default owner identity,
	// because it is the address the installation owner controls.
	function isOwner(personId) {
		if (!personId) return false;
		const user = store.get().users[personId];
		if (!user) return false;
		if (user.owner === true) return true;
		if (ownerPersonId && user.id === ownerPersonId) return true;
		const explicit = String(ownerEmail || '').trim().toLowerCase();
		const configured = explicit || String(config.get().from || '').trim().toLowerCase();
		return Boolean(configured && String(user.email || '').trim().toLowerCase() === configured);
	}
	return { status, configure, request, requestEmail, requestTelegram, verify, session, end, manage, localBrowser, browserPerson, registerBrowser, manageBrowser, access, evictPerson, isOwner,
		consumeTelegramLink, linkTelegramStart, unlinkTelegramChat,
		revokeAll() { for (const key of Object.keys(store.get().sessions)) revoke('email:' + key); store.get().sessions = {}; store.get().challenges = {}; store.save(); },
		list: () => ({ people: Object.values(store.get().users).map(publicUser), devices: { ...store.get().devices }, browsers: Object.values(store.get().sessions).filter(s => s.expires > clock()), localBrowsers: Object.values(store.get().localBrowsers) }),
		device: id => { const person = access(store.get().devices[id]); return person?.status === 'approved' ? { personId: person.personId, personName: person.personName, expiry: person.expiry, capabilities: person.capabilities, loginChannel: person.loginChannel, expired: person.expired } : {}; },
		validOwner: key => { const s = store.get().sessions[key.slice(6)]; return config.get().enabled && s?.expires > clock() && store.get().users[s.personId]?.status === 'approved'; },
		revokeBrowser(id) { for (const [key, s] of Object.entries(store.get().sessions)) if (s.id === id) { delete store.get().sessions[key]; revoke('email:' + key); } store.save(); }
	};
}
