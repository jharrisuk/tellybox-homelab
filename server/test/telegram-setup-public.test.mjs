import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { defaultConfig, validateConfig, redacted, materialize, defaultTelegramReports } from '../homelab/config.mjs';
import { createSetup } from '../homelab/admin.mjs';
import { createTelegramLogin } from '../telegram-login.mjs';

const TOKEN = '123456789:' + 'A'.repeat(24);
const OTHER_TOKEN = '987654321:' + 'B'.repeat(24);
const BOT = 'tellybox_login_bot';

function directory(t) {
	const dir = mkdtempSync(path.join(tmpdir(), 'tellybox-telegram-setup-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const configured = (overrides = {}) => {
	const config = defaultConfig();
	config.services.telegram = {
		enabled: true,
		token: TOKEN,
		username: BOT,
		reports: { enabled: true, frequency: '6h', onFailure: true, expiryWarnings: false, quietHours: { start: '22:30', end: '07:00' } },
		...overrides
	};
	return config;
};

test('public defaults keep sign-in off and status reports on daily', () => {
	const reports = defaultConfig().services.telegram.reports;
	assert.deepEqual(reports, { enabled: true, frequency: 'daily', onFailure: true, expiryWarnings: true, quietHours: { start: null, end: null } });
	assert.deepEqual(validateConfig(defaultConfig()).services.telegram.reports, defaultTelegramReports());
	assert.equal(defaultConfig().services.telegram.enabled, false);
});

test('Telegram settings round-trip and validation falls back on bad report values', () => {
	const config = validateConfig(configured());
	assert.equal(config.services.telegram.enabled, true);
	assert.equal(config.services.telegram.token, TOKEN);
	assert.equal(config.services.telegram.username, BOT);
	assert.deepEqual(config.services.telegram.reports, { enabled: true, frequency: '6h', onFailure: true, expiryWarnings: false, quietHours: { start: '22:30', end: '07:00' } });
	assert.equal(validateConfig(config, config).services.telegram.token, TOKEN, 'a blank save keeps the saved token');

	const fallback = validateConfig(configured({ reports: {
		enabled: 'yes', frequency: 'weekly', onFailure: 'no', expiryWarnings: 1,
		quietHours: { start: '25:00', end: '7:00' }, unknown: 'ignored'
	} }));
	assert.deepEqual(fallback.services.telegram.reports, { enabled: true, frequency: 'daily', onFailure: true, expiryWarnings: true, quietHours: { start: null, end: null } });
	assert.equal(Object.hasOwn(fallback.services.telegram.reports, 'unknown'), false);

	assert.throws(() => validateConfig(configured({ token: 'not-a-token' })), /bot token/i);
	assert.throws(() => validateConfig(configured({ username: 'bad name' })), /bot username/i);
	assert.throws(() => validateConfig(configured({ token: '', enabled: true })), /needs the bot token/i);
});

test('the bot token is redacted on GET but reports survive', () => {
	const safe = redacted(validateConfig(configured()));
	assert.equal(safe.services.telegram.token, undefined);
	assert.equal(safe.services.telegram.tokenSaved, true);
	assert.equal(safe.services.telegram.tokenLast4, TOKEN.slice(-4));
	assert.deepEqual(safe.services.telegram.reports, { enabled: true, frequency: '6h', onFailure: true, expiryWarnings: false, quietHours: { start: '22:30', end: '07:00' } });
	assert.equal(JSON.stringify(safe).includes(TOKEN), false);

	safe.services.telegram.token = '';
	assert.equal(validateConfig(safe, validateConfig(configured())).services.telegram.token, TOKEN);
});

test('materialize writes a login file only when sign-in is enabled', t => {
	const dir = directory(t);
	const env = materialize(validateConfig(configured()), dir);
	const saved = JSON.parse(readFileSync(path.join(env.AUTH_DIR, 'telegram-login.json'), 'utf8'));
	assert.deepEqual(saved, { enabled: true, token: TOKEN, username: BOT });

	const off = defaultConfig();
	materialize(validateConfig(off), dir);
	assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'access', 'telegram-login.json'), 'utf8')), { enabled: false });
});

async function setupFixture(t, fetcher) {
	const dir = directory(t);
	const setup = createSetup({ directory: dir, apply: async () => {}, fetcher });
	const server = setup.app.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => server.close());
	const base = 'http://127.0.0.1:' + server.address().port;
	const req = (route, body, headers = {}) => fetch(base + '/api/setup/' + route, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: base }), ...headers },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const bootstrap = JSON.parse(readFileSync(path.join(dir, 'bootstrap.json'), 'utf8')).token;
	const claimed = await req('login', { bootstrap, password: 'test-only-password-1234' });
	assert.equal(claimed.status, 200);
	const headers = { Cookie: claimed.headers.get('set-cookie').split(';')[0] };
	return { base, dir, headers, req };
}

test('the Telegram test route calls getMe and never echoes the token', async t => {
	const seen = [];
	const f = await setupFixture(t, async (url, init) => {
		seen.push({ url, init });
		return new Response(JSON.stringify({ ok: true, result: { username: BOT } }), { status: 200, headers: { 'content-type': 'application/json' } });
	});

	assert.equal((await f.req('telegram/test', { token: TOKEN })).status, 401, 'only the owner session may test a token');

	let response = await f.req('telegram/test', { token: TOKEN }, f.headers);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body, { ok: true, username: BOT, message: 'Connected as @' + BOT + '.' });
	assert.equal(JSON.stringify(body).includes(TOKEN), false);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, 'https://api.telegram.org/bot' + TOKEN + '/getMe');

	response = await f.req('telegram/test', {}, f.headers);
	assert.equal(response.status, 400, 'a saved token is required when the field is blank');
	assert.equal((await response.json()).ok, false);
});

test('the Telegram test route reports rejection and unreachable Telegram', async t => {
	let mode = 'reject';
	const f = await setupFixture(t, async () => {
		if (mode === 'throw') throw Error('network down');
		return new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
	});

	let response = await f.req('telegram/test', { token: TOKEN }, f.headers);
	assert.equal(response.status, 200);
	let body = await response.json();
	assert.equal(body.ok, false);
	assert.match(body.error, /rejected/i);
	assert.equal(JSON.stringify(body).includes(TOKEN), false);

	mode = 'throw';
	response = await f.req('telegram/test', { token: TOKEN }, f.headers);
	body = await response.json();
	assert.equal(body.ok, false);
	assert.match(body.error, /could not reach/i);
	assert.equal(JSON.stringify(body).includes(TOKEN), false);
});

test('a mounted token file wins over the saved configuration token', async t => {
	const dir = directory(t);
	const tokenFile = path.join(dir, 'token'), configFile = path.join(dir, 'telegram-login.json');
	writeFileSync(tokenFile, OTHER_TOKEN + '\n', { mode: 0o400 });
	writeFileSync(configFile, JSON.stringify({ enabled: true, token: TOKEN, username: BOT }));
	const urls = [];
	const bot = createTelegramLogin({
		tokenFile, configFile, watch: false, handleSignals: false, log: {},
		fetch: async url => { urls.push(String(url)); return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) }; }
	});
	assert.equal(bot.status().enabled, true);
	await bot.pollOnce();
	assert.ok(urls[0].includes(OTHER_TOKEN), 'the file token is used');
	assert.equal(urls[0].includes(TOKEN), false);
});

test('the saved configuration supplies a token when no token file exists', async t => {
	const dir = directory(t);
	const configFile = path.join(dir, 'telegram-login.json');
	writeFileSync(configFile, JSON.stringify({ enabled: true, token: TOKEN, username: BOT }));
	const urls = [], logs = [];
	const bot = createTelegramLogin({
		tokenFile: path.join(dir, 'missing-token'), configFile, watch: false, handleSignals: false,
		log: { error: message => logs.push(message), info: () => {} },
		fetch: async url => { urls.push(String(url)); return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) }; }
	});
	assert.equal(bot.status().enabled, true);
	await bot.pollOnce();
	assert.ok(urls[0].includes(TOKEN));
	assert.equal(urls.join(' ').includes(TOKEN), true);
	assert.equal(logs.join(' ').includes(TOKEN), false, 'the token is never logged');
});

test('disabled or tokenless configuration keeps the feature off and makes no call', async t => {
	const dir = directory(t);
	const configFile = path.join(dir, 'telegram-login.json');
	writeFileSync(configFile, JSON.stringify({ enabled: false, token: TOKEN }));
	let calls = 0;
	const bot = createTelegramLogin({
		tokenFile: path.join(dir, 'missing-token'), configFile, watch: false, handleSignals: false, log: {},
		fetch: async () => { calls++; throw Error('must not be called'); }
	});
	assert.equal(bot.status().enabled, false);
	await assert.rejects(() => bot.pollOnce(), error => error.code === 'TELEGRAM_OFF');
	assert.equal(calls, 0);
});

test('the config watcher starts and stops the poller on change', async t => {
	const dir = directory(t);
	const configFile = path.join(dir, 'telegram-login.json');
	writeFileSync(configFile, JSON.stringify({ enabled: true, token: TOKEN, username: BOT }));
	const urls = [], logs = [];
	let getMe = 0;
	const fetchImpl = async (url, init) => {
		const method = String(url).split('/').pop();
		urls.push(String(url));
		if (method === 'getMe') {
			getMe++;
			return { ok: true, status: 200, json: async () => ({ ok: true, result: { username: BOT } }) };
		}
		if (method === 'getUpdates') {
			return new Promise((resolve, reject) => {
				init.signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })), { once: true });
			});
		}
		throw Error('unexpected ' + method);
	};
	const bot = createTelegramLogin({
		tokenFile: path.join(dir, 'missing-token'), configFile, watch: false, handleSignals: false, watchIntervalMs: 10,
		log: { error: message => logs.push(message), info: () => {} }, fetch: fetchImpl
	});
	const started = bot.start();
	for (let i = 0; i < 50 && !(bot.running && getMe); i++) await new Promise(resolve => setTimeout(resolve, 10));
	assert.equal(bot.status().enabled, true);
	assert.equal(bot.running, true);

	await new Promise(resolve => setTimeout(resolve, 15));
	writeFileSync(configFile, JSON.stringify({ enabled: false }));
	await bot.refreshConfig();
	assert.equal(bot.status().enabled, false);
	assert.equal(bot.running, false);

	await new Promise(resolve => setTimeout(resolve, 15));
	writeFileSync(configFile, JSON.stringify({ enabled: true, token: OTHER_TOKEN, username: BOT }));
	const before = getMe;
	await bot.refreshConfig();
	for (let i = 0; i < 50 && !(bot.running && getMe > before); i++) await new Promise(resolve => setTimeout(resolve, 10));
	assert.equal(bot.status().enabled, true);
	assert.ok(urls.some(url => url.includes(OTHER_TOKEN)), 'the poller restarted with the new token');
	assert.equal(logs.join(' ').includes(TOKEN), false);
	assert.equal(logs.join(' ').includes(OTHER_TOKEN), false);

	bot.stop();
	await started;
	assert.equal(bot.running, false);
});

test('the setup UI exposes Telegram sign-in and status-report controls', () => {
	const script = readFileSync(new URL('../homelab/public/setup.js', import.meta.url), 'utf8');
	const services = readFileSync(new URL('../homelab/services.mjs', import.meta.url), 'utf8');
	for (const marker of ['telegramReportControls', "'Send a status report'", "'How often'", "'Send immediately when something fails'",
		"'Warn about expiring accounts'", "'Quiet hours start'", "'Quiet hours end'", "type = 'time'",
		'never tokens or emails', "request('telegram/test'", "'Replace token'", "data-report"]) assert.ok(script.includes(marker), marker);
	assert.ok(services.includes("id: 'telegram'"));
	assert.ok(services.includes('Telegram sign-in'));
});
