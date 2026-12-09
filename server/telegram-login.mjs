// Dedicated Telegram login bot: one in-process long poller, no AI, no free-form
// commands.
//
// Security model
//  - The token is read from a file and is never logged or returned by status().
//  - getUpdates is never called without a token.
//  - Only "/start <code>", "/stop", "/approve <code>", "/deny <code>" and
//    "dev:<code>:approve|deny" button callbacks are handled; every other
//    message and callback is ignored, so the bot can never become an assistant
//    or a general admin surface.
//  - A chat id is the identity. Usernames are display text only and are never
//    used as a delivery address.
//  - Device decisions require the sender's chat id to belong to an
//    administrator. The state change lives in app-access.mjs; this module only
//    transports the decision and the audit actor.
//  - Link codes are validated and consumed by people.mjs; this module only
//    transports the text.

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const defaultTokenFile = '/run/secrets/telegram-login-token';
export const defaultApiBase = 'https://api.telegram.org';
// The installation settings page stores the bot token in its private config
// volume. The media process reads only the materialized copy below, so the
// setup volume is never mounted into the media container.
export const defaultConfigFile = process.env.TELEGRAM_LOGIN_CONFIG
	|| (process.env.AUTH_DIR ? path.join(process.env.AUTH_DIR, 'telegram-login.json') : '');
export const botTokenPattern = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;

export function readTelegramConfig(file) {
	if (!file) return {};
	try {
		const value = JSON.parse(readFileSync(file, 'utf8'));
		return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
	} catch { return {}; }
}

function tokenFromConfig(value) {
	if (!value || value.enabled !== true || typeof value.token !== 'string') return '';
	const token = value.token.trim();
	return botTokenPattern.test(token) ? token : '';
}

// A token is a password. A file readable by the group or the world is refused
// rather than silently used, so a bad mount cannot quietly widen access.
const reportedTokenFiles = new Set();
function reportTokenFile(file, message, log) {
	if (reportedTokenFiles.has(file)) return;
	reportedTokenFiles.add(file);
	log?.error?.(message);
}
export function readBotToken(file = process.env.TELEGRAM_LOGIN_BOT_TOKEN_FILE || defaultTokenFile, { log = console, quiet = false } = {}) {
	if (!file) return '';
	let stat;
	try { stat = statSync(file); }
	catch (error) {
		const detail = error?.code === 'ENOENT' ? 'was not found' : `could not be read${error?.code ? ` (${error.code})` : ''}`;
		if (!quiet) reportTokenFile(file, `Telegram sign-in is off: token file ${file} ${detail}.`, log);
		return '';
	}
	if (!stat.isFile()) {
		if (!quiet) reportTokenFile(file, `Telegram sign-in is off: token path ${file} is not a regular file.`, log);
		return '';
	}
	const mode = stat.mode & 0o777;
	if (mode & 0o077) {
		if (!quiet) reportTokenFile(file, `Telegram sign-in is off: token file ${file} has mode ${mode.toString(8).padStart(3, '0')}; require 0600 or 0400 (no group/world bits).`, log);
		return '';
	}
	try { return String(readFileSync(file, 'utf8')).trim(); }
	catch (error) {
		if (!quiet) reportTokenFile(file, `Telegram sign-in is off: token file ${file} could not be read${error?.code ? ` (${error.code})` : ''}.`, log);
		return '';
	}
}

function cleanUsername(value) {
	return String(value || '').trim().replace(/^@/, '');
}

function chatId(value) {
	const text = String(value ?? '').trim();
	return /^-?\d{1,32}$/.test(text) ? text : '';
}

function commandName(text) {
	return String(text || '').trim().split(/\s+/)[0].toLowerCase();
}

export function createTelegramLogin(options = {}) {
	const {
		token: suppliedToken,
		tokenFile = process.env.TELEGRAM_LOGIN_BOT_TOKEN_FILE || defaultTokenFile,
		configFile = defaultConfigFile,
		watch = Boolean(configFile),
		watchIntervalMs = 30000,
		username: suppliedUsername = process.env.TELEGRAM_LOGIN_BOT_USERNAME || '',
		fetch: fetchImpl = globalThis.fetch,
		apiBase = defaultApiBase,
		clock = Date.now,
		audit,
		people,
		personAdmin = () => false,
		deviceDecide = null,
		log = console,
		pollTimeoutSeconds = 25,
		backoffBase = 1000,
		backoffMax = 60000,
		requestTimeoutMs = (pollTimeoutSeconds + 20) * 1000,
		identityRetryBase = 1000,
		identityRetryMax = 60000,
		handleSignals = true,
		sleep: sleepOption
	} = options;

	const initialConfig = readTelegramConfig(configFile);
	// Precedence: an explicit token (tests), then the mounted token file, then
	// the installation configuration when it is enabled. An existing file-based
	// token keeps working without any setup-page change.
	let token = suppliedToken === undefined
		? (readBotToken(tokenFile, { log, quiet: Boolean(configFile) }) || tokenFromConfig(initialConfig))
		: String(suppliedToken || '').trim();
	let botUsername = cleanUsername(suppliedUsername) || cleanUsername(initialConfig.username);
	let desired = false;
	let identityLoaded = false;
	let identityRetries = 0;
	let identityRetryAt = 0;
	let rejected = false;
	let running = false;
	let controller = null;
	let loop = null;
	let offset = 0;
	let failures = 0;
	let watchTimer = null;
	let lastConfigMtime = null;
	let refreshing = false;
	const signals = [];

	const peopleApi = () => (typeof people === 'function' ? people() : people);
	const sleep = sleepOption || ((ms, signal) => new Promise(resolve => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(finish, ms);
		timer.unref?.();
		function finish() { signal?.removeEventListener('abort', finish); clearTimeout(timer); resolve(); }
		signal?.addEventListener('abort', finish, { once: true });
	}));

	function status() {
		return { enabled: Boolean(token) && !rejected, username: botUsername, valid: Boolean(token) && !rejected };
	}

	function abortSignal(signal) {
		const list = [signal, AbortSignal.timeout?.(requestTimeoutMs)].filter(Boolean);
		if (list.length <= 1) return list[0];
		return AbortSignal.any ? AbortSignal.any(list) : signal;
	}

	async function call(method, payload, signal) {
		if (!token) throw Object.assign(Error('Telegram login bot is not configured.'), { code: 'TELEGRAM_OFF' });
		const response = await fetchImpl(`${apiBase}/bot${token}/${method}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload || {}),
			signal: abortSignal(signal)
		});
		let data = null;
		try { data = await response.json(); } catch { /* Telegram returned no JSON. */ }
		if (!response.ok || !data?.ok) {
			const error = Object.assign(Error(`Telegram ${method} failed.`), {
				status: response.status,
				code: data?.error_code || response.status,
				description: typeof data?.description === 'string' ? data.description.slice(0, 200) : ''
			});
			throw error;
		}
		return data.result;
	}

	async function learnIdentity({ retry = false } = {}) {
		if (!token || identityLoaded || rejected) return;
		if (retry && clock() < identityRetryAt) return;
		try {
			const me = await call('getMe', {}, controller?.signal);
			if (!me?.username) throw Object.assign(Error('Telegram getMe returned no username.'), { code: 'TELEGRAM_NO_USERNAME' });
			botUsername = cleanUsername(me.username);
			identityLoaded = true;
			identityRetries = 0;
			identityRetryAt = 0;
			log.info?.(`Telegram login bot @${botUsername || 'unknown'}`);
		} catch (error) {
			// A rejected token is permanent; a transient failure is retried from
			// the poll loop with a capped backoff. The token itself is never
			// included in a log line.
			if (error.code === 401 || error.status === 401 || error.code === 404) {
				rejected = true;
				log.error?.('Telegram login bot token was rejected.');
			} else if (retry) {
				identityRetries++;
				identityRetryAt = clock() + Math.min(identityRetryMax, identityRetryBase * 2 ** Math.min(identityRetries - 1, 6));
			}
		}
	}

	async function sendMessage({ chatId: target, text, replyMarkup } = {}) {
		const id = chatId(target);
		if (!id || typeof text !== 'string' || !text.trim()) return false;
		if (!token || rejected) return false;
		const payload = { chat_id: id, text: text.slice(0, 4096), disable_web_page_preview: true };
		if (replyMarkup && typeof replyMarkup === 'object' && !Array.isArray(replyMarkup)) payload.reply_markup = replyMarkup;
		await call('sendMessage', payload);
		return true;
	}

	// Stop the callback spinner before any store work. The action may be slow or
	// fail; Telegram still gets its acknowledgement, and the outcome is sent as
	// a separate message so a double answer is impossible.
	async function answerCallback(id, text) {
		if (!token || rejected) return false;
		const query = String(id ?? '').trim();
		if (!query) return false;
		try {
			await call('answerCallbackQuery', { callback_query_id: query, ...(text ? { text: String(text).slice(0, 200) } : {}) });
			return true;
		} catch (error) {
			log.error?.(`Telegram callback answer failed: ${error.description || error.message}`);
			return false;
		}
	}

	function selfActor(person) {
		return { ip: 'telegram', browser: 'Telegram login bot', ...(person ? { personId: person.id, personName: person.name } : {}) };
	}

	async function reply(id, text) {
		try { await sendMessage({ chatId: id, text }); }
		catch (error) { log.error?.(`Telegram login reply failed: ${error.description || error.message}`); }
	}

	async function handleStart(message, id, code) {
		const api = peopleApi();
		const from = message.from || {};
		const name = [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 120);
		if (!code) {
			const linked = api.linkTelegramStart?.(from.username || '', { chatId: id, username: from.username || '', name }, selfActor(null));
			if (!linked?.ok) {
				await reply(id, 'Ask the owner to add you, or request access on the sign-in page first.');
				return;
			}
			if (linked.status === 'approved') {
				await reply(id, 'You are linked. Return to the sign-in page and press Send my code.');
				return;
			}
			await reply(id, 'Request received. The owner will approve your access. You can close this chat.');
			if (linked.newlyLinked) await notifyAccountRequest(linked.username);
			return;
		}
		const result = api.consumeTelegramLink(code, { chatId: id, username: from.username || '', name }, selfActor(null));
		if (result?.ok) await reply(id, 'Tellybox is linked to your account. You can now sign in with Telegram. Send /stop at any time to remove it.');
		else await reply(id, 'That link code is invalid or has expired. Open Tellybox, create a new Telegram link code and try again.');
	}

	async function handleStop(id) {
		const api = peopleApi();
		const result = api.unlinkTelegramChat(id, selfActor(null));
		if (result?.ok) await reply(id, 'Telegram sign-in has been removed from your Tellybox account. Email sign-in still works.');
		else await reply(id, 'This Telegram chat was not linked to a Tellybox account. Nothing changed.');
	}

	function peopleList() {
		const api = peopleApi();
		try { return api?.list ? (api.list().people || []) : []; }
		catch { return []; }
	}

	function personForChat(id) {
		return peopleList().find(person => String(person.telegramChatId ?? '') === id) || null;
	}

	// Same administrator predicate as the web routes: the installation owner or
	// an account linked to an approved admin app. Only chats that are both
	// administrators and actually linked receive a device notice.
	function adminChats() {
		const seen = new Set(), result = [];
		for (const person of peopleList()) {
			const id = chatId(person.telegramChatId);
			if (!id || seen.has(id)) continue;
			let allowed = false;
			try { allowed = Boolean(personAdmin(person.id)); }
			catch { allowed = false; }
			if (!allowed) continue;
			seen.add(id);
			result.push({ id: person.id, name: person.name || '', chatId: id });
		}
		return result;
	}

	// A bare /start from a pending requester notifies the linked administrators.
	// The username is display text only, and the message never carries a code or a
	// chat id. Nothing is attempted when the bot is off or nobody is linked.
	async function notifyAccountRequest(username) {
		if (!token || rejected) return 0;
		const handle = cleanUsername(username).slice(0, 32);
		if (!handle) return 0;
		const targets = adminChats();
		if (!targets.length) return 0;
		let sent = 0;
		for (const target of targets) {
			try { if (await sendMessage({ chatId: target.chatId, text: `New Tellybox access request: @${handle}` })) sent++; }
			catch (error) { log.error?.(`Telegram access request notice failed: ${error.description || error.message}`); }
		}
		return sent;
	}

	// One message per administrator per enrolment. The token is never part of the
	// text, and no message is attempted when the bot is off or nobody is linked.
	async function notifyPendingDevice(record) {
		if (!token || rejected || !record) return 0;
		if (record.status && record.status !== 'pending') return 0;
		const code = String(record.code || '').trim().toUpperCase();
		if (!/^[A-F0-9]{8}$/.test(code)) return 0;
		const targets = adminChats();
		if (!targets.length) return 0;
		const lines = ['New Tellybox device request', `Name: ${record.name || 'Unknown device'}`];
		if (record.platform) lines.push(`Platform: ${record.platform}`);
		lines.push(`IP: ${record.ip || 'unknown'}`, `Code: ${code}`, '', 'Approve or deny with the buttons below, or in Settings → People & access.');
		const text = lines.join('\n');
		const replyMarkup = { inline_keyboard: [[
			{ text: 'Approve', callback_data: `dev:${code}:approve` },
			{ text: 'Deny', callback_data: `dev:${code}:deny` }
		]] };
		let sent = 0;
		for (const target of targets) {
			try { if (await sendMessage({ chatId: target.chatId, text, replyMarkup })) sent++; }
			catch (error) { log.error?.(`Telegram device notice failed: ${error.description || error.message}`); }
		}
		return sent;
	}

	async function decideDevice(rawCode, decision, id, callbackId = null) {
		if (!token || rejected) return { ok: false, reason: 'off' };
		const code = String(rawCode || '').trim().toUpperCase();
		const person = personForChat(id);
		let allowed = false;
		if (person) {
			try { allowed = Boolean(personAdmin(person.id)); }
			catch { allowed = false; }
		}
		// Acknowledge the button before the store is touched. The acknowledgement
		// carries the refusal text when the actor is not an administrator, so the
		// answer is visible even if the follow-up message cannot be delivered.
		if (callbackId) await answerCallback(callbackId, allowed ? '' : 'Not authorised.');
		if (!allowed) {
			await reply(id, 'Not authorised. Only a linked administrator can approve or deny devices.');
			return { ok: false, reason: 'forbidden' };
		}
		if (!deviceDecide) {
			await reply(id, 'Device approval is unavailable. Open Settings → People & access.');
			return { ok: false, reason: 'unavailable' };
		}
		let result;
		try { result = await deviceDecide(code, decision, selfActor(person)); }
		catch (error) {
			log.error?.(`Telegram device decision failed: ${error.description || error.message}`);
			await reply(id, 'That device request could not be updated. Open Settings → People & access to review it.');
			return { ok: false, reason: 'failed' };
		}
		if (result?.ok) {
			const name = result.device?.name || 'the device';
			await reply(id, decision === 'approve' ? `Approved ${name}.` : `Denied ${name}.`);
		} else {
			await reply(id, 'Already handled. Nothing changed.');
		}
		return result || { ok: false, reason: 'handled' };
	}

	async function handleCallback(query) {
		// No token means the feature is off even if handleUpdate is called directly.
		if (!token || rejected) return;
		const data = typeof query?.data === 'string' ? query.data : '';
		if (!data.startsWith('dev:')) return;
		const chat = query.message?.chat || {};
		if (chat.type && chat.type !== 'private') return;
		const id = chatId(query.from?.id ?? chat.id);
		if (!id) return;
		const match = /^dev:([A-Fa-f0-9]{8}):(approve|deny)$/.exec(data);
		// A malformed dev: callback is acknowledged but otherwise ignored.
		if (!match) { await answerCallback(query.id); return; }
		await decideDevice(match[1], match[2], id, query.id);
	}

	async function handleUpdate(update) {
		if (update?.callback_query) {
			await handleCallback(update.callback_query);
			return;
		}
		const message = update?.message;
		if (!message || typeof message.text !== 'string') return;
		const chat = message.chat || {};
		if (chat.type && chat.type !== 'private') return;
		const id = chatId(chat.id);
		if (!id) return;
		const text = message.text.trim();
		const start = /^\/start(?:@([A-Za-z0-9_]{5,32}))?(?:\s+(\S+))?$/.exec(text);
		if (start) {
			const addressed = start[1];
			if (addressed && botUsername && addressed.toLowerCase() !== botUsername.toLowerCase()) return;
			// A bare /start is the account-request link step; "/start <code>"
			// remains the admin-issued link flow. No other command is handled.
			await handleStart(message, id, start[2]);
			return;
		}
		const approval = /^\/(approve|deny)(?:@([A-Za-z0-9_]{5,32}))?\s+([A-Fa-f0-9]{8})$/.exec(text);
		if (approval) {
			const addressed = approval[2];
			if (addressed && botUsername && addressed.toLowerCase() !== botUsername.toLowerCase()) return;
			// The fallback for clients that cannot render inline buttons.
			await decideDevice(approval[3], approval[1], id);
			return;
		}
		if (commandName(text) === '/stop') {
			const stop = /^\/stop(?:@([A-Za-z0-9_]{5,32}))?$/.exec(text);
			if (!stop) return;
			const addressed = stop[1];
			if (addressed && botUsername && addressed.toLowerCase() !== botUsername.toLowerCase()) return;
			await handleStop(id);
		}
	}

	async function pollOnce({ signal } = {}) {
		const updates = await call('getUpdates', { offset, timeout: pollTimeoutSeconds, allowed_updates: ['message', 'callback_query'] }, signal);
		for (const update of Array.isArray(updates) ? updates : []) {
			const id = Number(update?.update_id);
			if (Number.isFinite(id) && id >= offset) offset = id + 1;
			try { await handleUpdate(update); }
			catch (error) { log.error?.(`Telegram login update failed: ${error.description || error.message}`); }
		}
		return Array.isArray(updates) ? updates.length : 0;
	}

	async function poll() {
		while (running) {
			if (!identityLoaded && !rejected) {
				await learnIdentity({ retry: true });
				if (rejected) break;
			}
			try {
				await pollOnce({ signal: controller.signal });
				failures = 0;
			} catch (error) {
				if (!running || controller.signal.aborted || error?.name === 'AbortError') break;
				failures++;
				const delay = Math.min(backoffMax, backoffBase * 2 ** Math.min(failures - 1, 10));
				await sleep(delay, controller.signal);
			}
		}
	}

	function attachSignals() {
		if (!handleSignals || signals.length) return;
		for (const name of ['SIGTERM', 'SIGINT']) {
			const handler = () => {
				stop();
				// Re-raise with the default handler so shutdown still terminates.
				process.removeListener(name, handler);
				try { process.kill(process.pid, name); } catch { /* already exiting */ }
			};
			process.once(name, handler);
			signals.push([name, handler]);
		}
	}

	function detachSignals() {
		for (const [name, handler] of signals.splice(0)) process.removeListener(name, handler);
	}

	function stopWatcher() {
		if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
		lastConfigMtime = null;
	}

	function configMtime() {
		try { return statSync(configFile).mtimeMs; }
		catch { return null; }
	}

	function startWatcher() {
		if (!configFile || !watch || watchTimer) return;
		lastConfigMtime = configMtime();
		watchTimer = setInterval(() => { void refreshConfig(); }, watchIntervalMs);
		watchTimer.unref?.();
	}

	async function stopLoop() {
		running = false;
		try { controller?.abort(); } catch { /* already aborted */ }
		detachSignals();
		const current = loop;
		loop = null;
		if (current) { try { await current; } catch { /* poll() contains its own failures */ } }
	}

	function begin() {
		if (!token || rejected || running) return status();
		running = true;
		controller = new AbortController();
		attachSignals();
		loop = (async () => {
			await learnIdentity();
			if (!running || !token || rejected) return;
			await poll();
		})().finally(() => { running = false; loop = null; });
		return status();
	}

	// Re-read the materialized configuration after an apply, or on the 30 s
	// timer. A mounted token file still wins; removing it falls back to the
	// saved configuration. The token itself is never logged.
	async function refreshConfig() {
		if (!configFile || refreshing) return status();
		const mtime = configMtime();
		if (mtime === lastConfigMtime) return status();
		lastConfigMtime = mtime;
		refreshing = true;
		try {
			const config = readTelegramConfig(configFile);
			const nextToken = suppliedToken !== undefined ? String(suppliedToken || '').trim()
				: (readBotToken(tokenFile, { log, quiet: true }) || tokenFromConfig(config));
			const nextUsername = cleanUsername(suppliedUsername) || cleanUsername(config.username);
			const tokenChanged = nextToken !== token;
			const usernameChanged = Boolean(nextUsername) && !identityLoaded && nextUsername !== botUsername;
			if (!tokenChanged && !usernameChanged) return status();
			const shouldRun = desired;
			await stopLoop();
			token = nextToken;
			if (tokenChanged || usernameChanged) botUsername = nextUsername;
			identityLoaded = false; identityRetries = 0; identityRetryAt = 0; rejected = false; failures = 0; offset = 0;
			if (shouldRun) begin();
			return status();
		} finally { refreshing = false; }
	}

	function stop() {
		desired = false;
		stopWatcher();
		running = false;
		try { controller?.abort(); } catch { /* already aborted */ }
		detachSignals();
	}

	async function start() {
		desired = true;
		startWatcher();
		begin();
		const current = loop;
		if (current) { try { await current; } catch { /* poll() contains its own failures */ } }
		return status();
	}

	return {
		start,
		stop,
		pollOnce,
		sendMessage,
		notifyPendingDevice,
		notifyAccountRequest,
		status,
		handleUpdate,
		refreshConfig,
		get running() { return running; },
		get watching() { return Boolean(watchTimer); },
		get offset() { return offset; },
		get username() { return botUsername; }
	};
}
