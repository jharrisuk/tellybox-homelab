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
export function createPeople(directory, { clock = Date.now, deliver, audit, revoke = () => {}, loginUrl = '/login', ownerEmail = '', ownerPersonId = '' } = {}) {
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
		for (const [id, c] of Object.entries(state.challenges)) if (c.expires < clock()) delete state.challenges[id];
		for (const [id, s] of Object.entries(state.sessions)) if (s.expires < clock()) delete state.sessions[id];
	}
	function signature(id, code) { return createHmac('sha256', store.get().secret).update(id + ':' + code).digest('hex'); }
	async function request(email, ip, identity = { ip }) {
		if (!status().enabled) throw fail('Email sign-in is not enabled yet.', 503);
		if (typeof email !== 'string' || email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) throw fail('Enter your email address.');
		email = email.trim().toLowerCase();
		throttle('ip:' + ip, 8, 15 * 60000);
		clean(); const state = store.get();
		let user = Object.values(state.users).find(u => u.email === email);
		if (!user) {
			if (Object.keys(state.users).length >= 1000) throw fail('Please contact the owner.', 503);
			throttle('new-requests', 200, day);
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
	function verify({ challenge, code, remember }, identity) {
		if (!status().enabled) throw fail('Email sign-in is not enabled.', 403);
		throttle('verify:' + identity.ip, 30, 15 * 60000);
		const state = store.get(), c = /^[a-f0-9]{48}$/.test(challenge || '') && Object.hasOwn(state.challenges, challenge) ? state.challenges[challenge] : null;
		if (!c || c.expires <= clock() || c.attempts >= 5) throw fail('That code has expired. Request another.', 401);
		c.attempts++; store.save();
		if (!/^\d{8}$/.test(String(code)) || !timingSafeEqual(Buffer.from(c.hash, 'hex'), Buffer.from(signature(challenge, code), 'hex'))) throw fail('That code is not correct.', 401);
		const user = Object.values(state.users).find(u => u.email === c.email);
		if (user && expired(user)) {
			delete state.challenges[challenge]; store.save();
			audit?.record('login_blocked_expired', identity, { personId: user.id, personName: user.name });
			throw Object.assign(fail('This account has expired.', 403), { code: 'ACCOUNT_EXPIRED' });
		}
		delete state.challenges[challenge];
		if (!user || user.status !== 'approved') { store.save(); throw fail('This email needs the owner’s approval before signing in.', 403); }
		clean();
		const prior = Object.entries(state.sessions).filter(([, s]) => s.personId === user.id);
		for (const [key] of prior.slice(0, Math.max(0, prior.length - 19))) { delete state.sessions[key]; revoke('email:' + key); }
		const token = randomBytes(32).toString('hex'), expires = clock() + (remember === true ? 30 * day : day);
		state.sessions[hash(token)] = { id: randomBytes(16).toString('hex'), personId: user.id, expires, created: clock(), ip: identity.ip, browser: identity.browser };
		store.save();
		if (user.status === 'approved') audit?.record('login_success', { ...identity, personId: user.id, personName: user.name });
		return { token, expires, status: user.status, name: user.name };
	}
	function session(token, approved = true) {
		if (!config.get().enabled || !/^[a-f0-9]{64}$/.test(token || '')) return null;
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
	return { status, configure, request, verify, session, end, manage, localBrowser, browserPerson, registerBrowser, manageBrowser, access, evictPerson, isOwner,
		revokeAll() { for (const key of Object.keys(store.get().sessions)) revoke('email:' + key); store.get().sessions = {}; store.get().challenges = {}; store.save(); },
		list: () => ({ people: Object.values(store.get().users).map(publicUser), devices: { ...store.get().devices }, browsers: Object.values(store.get().sessions).filter(s => s.expires > clock()), localBrowsers: Object.values(store.get().localBrowsers) }),
		device: id => { const person = access(store.get().devices[id]); return person?.status === 'approved' ? { personId: person.personId, personName: person.personName, expiry: person.expiry, capabilities: person.capabilities, loginChannel: person.loginChannel, expired: person.expired } : {}; },
		validOwner: key => { const s = store.get().sessions[key.slice(6)]; return config.get().enabled && s?.expires > clock() && store.get().users[s.personId]?.status === 'approved'; },
		revokeBrowser(id) { for (const [key, s] of Object.entries(store.get().sessions)) if (s.id === id) { delete store.get().sessions[key]; revoke('email:' + key); } store.save(); }
	};
}
