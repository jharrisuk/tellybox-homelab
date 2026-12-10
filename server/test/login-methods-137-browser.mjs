/* Browser check for release 137: email is the default sign-in method and
 * Telegram is a segmented control, not a link.
 *
 * Serves the real public/login.html with a mocked /api/auth/status for the four
 * install shapes:
 *   both    - Email selected on load; Telegram is one click/arrow away.
 *   telegram- only the Telegram panel, no selector.
 *   email   - only the email panel, no selector.
 *   password- the shared password form, unchanged.
 *
 * Also checks the reset rules, the aria state, the radiogroup keyboard contract
 * (arrows, Home, End, Space and Enter keep focus in the group; only a pointer
 * click moves focus into the panel), the 44px touch target, desktop/mobile
 * layout and check-on-entry for an existing pending approval. Screenshots go to
 * outputs/login-137/after/. If Chrome is unavailable the check prints SKIP and
 * exits 0; it never claims a pass without running the browser.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const outDir = fileURLToPath(new URL('../../outputs/login-137/after/', import.meta.url));
mkdirSync(outDir, { recursive: true });
const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
	'/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean).find(candidate => existsSync(candidate));
if (!chromePath) { console.log('SKIP: Chrome or Chromium was not found. Set CHROME_PATH.'); process.exit(0); }

let mode = 'both';
let meStatus = 'signed-out';
const posts = [];
const meCalls = [];
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
const status = () => ({
	email: mode === 'both' || mode === 'email',
	telegram: mode === 'both' || mode === 'telegram',
	telegramBot: 'tellybox_login_bot',
	telegramReady: true,
	configured: mode !== 'unconfigured',
	local: false, home: false, authenticated: false, admin: true, person: null,
	loginChannel: mode === 'telegram' ? 'telegram' : 'email',
	capabilities: { live: true, vod: true, local: true, recordings: true }
});
function json(response, value, statusCode = 200) {
	response.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	response.end(JSON.stringify(value));
}
const server = createServer(async (request, response) => {
	const url = new URL(request.url, 'http://127.0.0.1');
	if (url.pathname === '/api/auth/status') { json(response, status()); return; }
	if (url.pathname.startsWith('/api/')) {
		let body = '';
		for await (const chunk of request) body += chunk;
		if (request.method === 'POST') posts.push(url.pathname);
		if (url.pathname === '/api/auth/email/me') { meCalls.push(Date.now()); json(response, { status: meStatus }); return; }
		if (url.pathname === '/api/auth/email/code') { json(response, { status: 'code-sent', challenge: 'test-challenge' }); return; }
		if (url.pathname === '/api/auth/telegram/code') { json(response, { status: 'code-sent', challenge: 'telegram-challenge' }); return; }
		if (url.pathname === '/api/auth/email/verify') { json(response, { status: 'approved' }); return; }
		json(response, {});
		return;
	}
	if (url.pathname === '/' || url.pathname === '/login' || url.pathname === '/login.html') {
		response.writeHead(200, { 'Content-Type': types['.html'] });
		response.end(readFileSync(join(publicDirectory, 'login.html')));
		return;
	}
	const file = normalize(join(publicDirectory, decodeURIComponent(url.pathname)));
	if (!file.startsWith(publicDirectory) || !existsSync(file)) { response.writeHead(404); response.end('not found'); return; }
	response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' });
	response.end(readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function targetFor(port) {
	for (let i = 0; i < 100; i++) {
		try {
			const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
			const target = list.find(item => item.type === 'page');
			if (target) return target;
		} catch {}
		await sleep(100);
	}
	throw new Error('Chrome did not expose a page target');
}
async function connect(target) {
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
	let id = 0;
	const pending = new Map();
	socket.onmessage = event => {
		const message = JSON.parse(event.data);
		if (message.id && pending.has(message.id)) {
			const { resolve, reject } = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) reject(new Error(JSON.stringify(message.error)));
			else resolve(message.result);
		}
	};
	const send = (method, params = {}) => new Promise((resolve, reject) => {
		const messageId = ++id;
		pending.set(messageId, { resolve, reject });
		socket.send(JSON.stringify({ id: messageId, method, params }));
	});
	return { socket, send };
}

const profile = mkdtempSync(join(tmpdir(), 'tellybox-login-137-'));
const child = spawn(chromePath, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
	'--no-default-browser-check', '--disable-extensions', '--no-sandbox', '--disable-dev-shm-usage',
	'--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

const checks = [];
function check(name, pass, detail = '') {
	checks.push({ name, pass });
	console.log((pass ? 'PASS' : 'FAIL') + ' - ' + name + (pass ? '' : ' :: ' + detail));
}

try {
	let port = 0;
	for (let i = 0; i < 100; i++) {
		const file = join(profile, 'DevToolsActivePort');
		if (existsSync(file)) { port = Number(readFileSync(file, 'utf8').split(/\r?\n/)[0]); if (port) break; }
		await sleep(100);
	}
	if (!port) throw new Error('Chrome did not open a DevTools port');
	const { send } = await connect(await targetFor(port));
	await send('Page.enable'); await send('Runtime.enable');
	async function evaluate(expression) {
		const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
		if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ' ' + JSON.stringify(result.exceptionDetails.exception));
		return result.result.value;
	}
	async function waitFor(expression, label) {
		for (let i = 0; i < 120; i++) {
			if (await evaluate(expression)) return;
			await sleep(100);
		}
		throw new Error('Timed out waiting for ' + label);
	}
	async function screenshot(name) {
		const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
		writeFileSync(join(outDir, name), Buffer.from(shot.data, 'base64'));
	}
	async function open(nextMode) {
		mode = nextMode;
		await send('Page.navigate', { url: origin + '/login.html' });
		await waitFor("document.readyState === 'complete' && document.querySelector('#authDescription').textContent.length > 0", 'login shell');
		await waitFor("document.querySelector('#authDescription').textContent !== 'Enter the shared remote access password to settle in.' || !document.querySelector('#loginMethods').hidden || !document.querySelector('#loginForm').hidden", 'status applied');
		await sleep(100);
	}
	const visible = selector => `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; return !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0; })()`;
	async function pressTab() {
		await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
		await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
		await sleep(30);
	}
	async function pressKey(key, code, virtualKeyCode) {
		await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode });
		await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode });
		await sleep(60);
	}
	// A real pointer click, so click handlers see detail 1 and the radio contract
	// (pointer activation may move focus, keyboard activation may not) is exercised.
	async function mouseClick(selector) {
		const box = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
		await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none', clickCount: 0 });
		await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
		await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
		await sleep(60);
	}

	for (const viewport of [{ name: 'desktop', width: 1280, height: 900, mobile: false }, { name: 'mobile', width: 390, height: 844, mobile: true }]) {
		await send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });

		// Both methods: email is the default panel.
		await open('both');
		await waitFor(visible('#emailLogin'), 'email panel');
		let state = await evaluate(`(() => {
			const group = document.querySelector('#loginMethods');
			const email = document.querySelector('#methodEmail'), telegram = document.querySelector('#methodTelegram');
			const card = document.querySelector('.auth-card').getBoundingClientRect();
			return {
				groupVisible: !group.hidden && group.getBoundingClientRect().height > 0,
				groupRole: group.getAttribute('role'),
				emailRole: email.getAttribute('role'),
				emailChecked: email.getAttribute('aria-checked'),
				telegramChecked: telegram.getAttribute('aria-checked'),
				emailTabIndex: email.tabIndex,
				telegramTabIndex: telegram.tabIndex,
				emailHidden: document.querySelector('#emailLogin').hidden,
				telegramHidden: document.querySelector('#telegramLogin').hidden,
				codeHidden: document.querySelector('#emailCode').hidden,
				description: document.querySelector('#authDescription').textContent,
				active: document.activeElement.id || document.activeElement.tagName,
				cardRight: card.right,
				groupRight: group.getBoundingClientRect().right,
				innerWidth,
				segmentHeights: [email.getBoundingClientRect().height, telegram.getBoundingClientRect().height],
				selectedBackground: getComputedStyle(email).backgroundColor,
				unselectedBorder: getComputedStyle(telegram).borderTopColor
			};
		})()`);
		check(viewport.name + ': the selector is a radiogroup', state.groupVisible && state.groupRole === 'radiogroup' && state.emailRole === 'radio', JSON.stringify(state));
		check(viewport.name + ': email is selected and visible on load', state.emailChecked === 'true' && state.telegramChecked === 'false' && !state.emailHidden, JSON.stringify(state));
		check(viewport.name + ': Telegram is hidden on load', state.telegramHidden && state.codeHidden, JSON.stringify(state));
		check(viewport.name + ': the email copy is exact', state.description === "Enter your email address. We'll send a sign-in code.", JSON.stringify(state.description));
		check(viewport.name + ': roving tabindex follows the selection', state.emailTabIndex === 0 && state.telegramTabIndex === -1, JSON.stringify(state));
		check(viewport.name + ': segments meet the 44px touch target', state.segmentHeights.every(height => height >= 44), JSON.stringify(state.segmentHeights));
		check(viewport.name + ': the card and selector fit the viewport', state.cardRight <= state.innerWidth && state.groupRight <= state.cardRight, JSON.stringify(state));
		check(viewport.name + ': the selected segment uses the green token', state.selectedBackground === 'rgb(199, 237, 137)', state.selectedBackground);
		check(viewport.name + ': the unselected segment keeps a border', state.unselectedBorder === 'rgb(48, 55, 46)', state.unselectedBorder);
		await screenshot('after-both-email-' + viewport.name + '.png');

		// Keyboard: arrow keys move focus within the group, not into the panel.
		await evaluate(`document.querySelector('#methodEmail').focus()`);
		const beforeArrow = posts.length;
		await pressKey('ArrowRight', 'ArrowRight', 39);
		state = await evaluate(`({
			checked: document.querySelector('#methodTelegram').getAttribute('aria-checked'),
			active: document.activeElement.id,
			telegramVisible: !document.querySelector('#telegramLogin').hidden,
			emailHidden: document.querySelector('#emailLogin').hidden,
			posts: ${posts.length}
		})`);
		check(viewport.name + ': ArrowRight selects Telegram and stays on the radio', state.checked === 'true' && state.active === 'methodTelegram', JSON.stringify(state));
		check(viewport.name + ': arrow selection does not submit', state.posts === beforeArrow, JSON.stringify(state));
		await screenshot('after-both-telegram-' + viewport.name + '.png');

		// Home and End reach the ends of the group and keep focus on the radio.
		await pressKey('Home', 'Home', 36);
		state = await evaluate(`({ checked: document.querySelector('#methodEmail').getAttribute('aria-checked'), active: document.activeElement.id, emailVisible: !document.querySelector('#emailLogin').hidden })`);
		check(viewport.name + ': Home selects Email and stays on the radio', state.checked === 'true' && state.active === 'methodEmail' && state.emailVisible, JSON.stringify(state));
		await pressKey('End', 'End', 35);
		state = await evaluate(`({ checked: document.querySelector('#methodTelegram').getAttribute('aria-checked'), active: document.activeElement.id, telegramVisible: !document.querySelector('#telegramLogin').hidden })`);
		check(viewport.name + ': End selects Telegram and stays on the radio', state.checked === 'true' && state.active === 'methodTelegram' && state.telegramVisible, JSON.stringify(state));

		// Space is radio activation: it selects but never pulls focus into the panel.
		const beforeSpace = posts.length;
		await pressKey(' ', 'Space', 32);
		state = await evaluate(`({
			checked: document.querySelector('#methodTelegram').getAttribute('aria-checked'),
			active: document.activeElement.id,
			telegramVisible: !document.querySelector('#telegramLogin').hidden,
			posts: ${posts.length}
		})`);
		check(viewport.name + ': Space keeps focus on the radio it activates', state.checked === 'true' && state.active === 'methodTelegram', JSON.stringify(state));
		check(viewport.name + ': Space does not submit or steal focus', state.posts === beforeSpace, JSON.stringify(state));

		// Pointer switch: Telegram panel, focus moved, nothing submitted.
		await mouseClick('#methodEmail');
		const beforeClick = posts.length;
		await mouseClick('#methodTelegram');
		await waitFor(visible('#telegramLogin'), 'Telegram panel');
		state = await evaluate(`({
			emailChecked: document.querySelector('#methodEmail').getAttribute('aria-checked'),
			telegramChecked: document.querySelector('#methodTelegram').getAttribute('aria-checked'),
			emailHidden: document.querySelector('#emailLogin').hidden,
			telegramVisible: !document.querySelector('#telegramLogin').hidden,
			activeName: document.activeElement.name || document.activeElement.id,
			description: document.querySelector('#authDescription').textContent,
			botNote: document.querySelector('#telegramBotNote').textContent,
			botNoteVisible: document.querySelector('#telegramLogin').contains(document.querySelector('#telegramBotNote')) && !document.querySelector('#telegramBotNote').hidden,
			posts: ${posts.length}
		})`);
		check(viewport.name + ': clicking Telegram selects its panel', state.telegramChecked === 'true' && state.emailChecked === 'false' && state.telegramVisible && state.emailHidden, JSON.stringify(state));
		check(viewport.name + ': a pointer click focuses the username field', state.activeName === 'telegramUsername', JSON.stringify(state));
		check(viewport.name + ': clicking Telegram does not submit', state.posts === beforeClick, JSON.stringify(state));
		check(viewport.name + ': the Telegram copy is exact', state.description === 'Enter your Telegram username. If it is linked, we will send a sign-in code in Telegram.', JSON.stringify(state.description));
		check(viewport.name + ': the bot note belongs to the Telegram panel', state.botNoteVisible && state.botNote.includes('Codes come from @tellybox_login_bot.'), JSON.stringify(state.botNote));

		// Reset: send an email code, switch away and back.
		await mouseClick('#methodEmail');
		await waitFor(visible('#emailLogin'), 'email panel again');
		await evaluate(`(() => {
			const input = document.querySelector('#emailLogin [name="email"]');
			input.value = 'guest@example.test';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			document.querySelector('#emailLogin').requestSubmit();
		})()`);
		await waitFor(`!document.querySelector('#emailCode').hidden`, 'email code step');
		await mouseClick('#methodTelegram');
		await waitFor(visible('#telegramLogin'), 'Telegram after code step');
		await mouseClick('#methodEmail');
		await waitFor(visible('#emailLogin'), 'email after reset');
		state = await evaluate(`({
			emailValue: document.querySelector('#emailLogin [name="email"]').value,
			codeHidden: document.querySelector('#emailCode').hidden,
			message: document.querySelector('#authMessage').textContent,
			activeName: document.activeElement.name || document.activeElement.id,
			telegramHidden: document.querySelector('#telegramLogin').hidden
		})`);
		check(viewport.name + ': switching back resets the email input and code step', state.emailValue === '' && state.codeHidden && state.telegramHidden, JSON.stringify(state));
		check(viewport.name + ': switching back focuses the email field and clears the message', state.activeName === 'email' && state.message === '', JSON.stringify(state));

		// Reset the Telegram form the same way.
		await mouseClick('#methodTelegram');
		await waitFor(visible('#telegramLogin'), 'Telegram for reset');
		await evaluate(`(() => {
			const input = document.querySelector('#telegramLogin [name="telegramUsername"]');
			input.value = '@viewer_one';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			document.querySelector('#telegramLogin').requestSubmit();
		})()`);
		await waitFor(`!document.querySelector('#telegramCode').hidden`, 'Telegram code step');
		await mouseClick('#methodEmail');
		await waitFor(visible('#emailLogin'), 'email while leaving Telegram');
		await mouseClick('#methodTelegram');
		await waitFor(visible('#telegramLogin'), 'Telegram after reset');
		state = await evaluate(`({
			username: document.querySelector('#telegramLogin [name="telegramUsername"]').value,
			codeValue: document.querySelector('#telegramCode [name="code"]').value,
			codeHidden: document.querySelector('#telegramCode').hidden,
			message: document.querySelector('#authMessage').textContent,
			activeName: document.activeElement.name || document.activeElement.id
		})`);
		check(viewport.name + ': switching back resets the Telegram input and code step', state.username === '' && state.codeValue === '' && state.codeHidden, JSON.stringify(state));
		check(viewport.name + ': switching back focuses the Telegram field and clears the message', state.activeName === 'telegramUsername' && state.message === '', JSON.stringify(state));

		// Tab reaches the selector and shows a focus ring on the selected segment.
		await evaluate(`document.activeElement.blur()`);
		let focused = '';
		for (let i = 0; i < 10; i++) {
			await pressTab();
			focused = await evaluate(`document.activeElement.id || document.activeElement.tagName`);
			if (focused === 'methodEmail' || focused === 'methodTelegram') break;
		}
		const ring = await evaluate(`(() => { const el = document.getElementById(${JSON.stringify(focused)}); if (!el) return { width: '0px', style: 'none' }; const style = getComputedStyle(el); return { width: style.outlineWidth, style: style.outlineStyle }; })()`);
		check(viewport.name + ': Tab reaches the selector with a visible focus ring', (focused === 'methodEmail' || focused === 'methodTelegram') && ring.width !== '0px' && ring.style !== 'none', JSON.stringify({ focused, ring }));

		// Email only.
		await open('email');
		await waitFor(visible('#emailLogin'), 'email-only panel');
		state = await evaluate(`({
			groupHidden: document.querySelector('#loginMethods').hidden,
			emailVisible: !document.querySelector('#emailLogin').hidden,
			telegramHidden: document.querySelector('#telegramLogin').hidden,
			passwordHidden: document.querySelector('#loginForm').hidden,
			description: document.querySelector('#authDescription').textContent,
			botNoteInEmail: document.querySelector('#emailLogin').textContent.includes('tellybox_login_bot')
		})`);
		check(viewport.name + ': email-only hides the selector and the Telegram panel', state.groupHidden && state.emailVisible && state.telegramHidden && state.passwordHidden, JSON.stringify(state));
		check(viewport.name + ': email-only keeps the bot note out of the panel', !state.botNoteInEmail, JSON.stringify(state));
		await screenshot('after-email-only-' + viewport.name + '.png');

		// Telegram only.
		await open('telegram');
		await waitFor(visible('#telegramLogin'), 'telegram-only panel');
		state = await evaluate(`({
			groupHidden: document.querySelector('#loginMethods').hidden,
			telegramVisible: !document.querySelector('#telegramLogin').hidden,
			emailHidden: document.querySelector('#emailLogin').hidden,
			passwordHidden: document.querySelector('#loginForm').hidden,
			description: document.querySelector('#authDescription').textContent,
			botNote: document.querySelector('#telegramBotNote').textContent
		})`);
		check(viewport.name + ': Telegram-only hides the selector and the email panel', state.groupHidden && state.telegramVisible && state.emailHidden && state.passwordHidden, JSON.stringify(state));
		check(viewport.name + ': Telegram-only keeps its bot note', state.botNote.includes('Codes come from @tellybox_login_bot.'), JSON.stringify(state));
		await screenshot('after-telegram-only-' + viewport.name + '.png');

		// Shared password only.
		await open('password');
		await waitFor(visible('#loginForm'), 'password form');
		state = await evaluate(`({
			passwordVisible: !document.querySelector('#loginForm').hidden,
			groupHidden: document.querySelector('#loginMethods').hidden,
			emailHidden: document.querySelector('#emailLogin').hidden,
			telegramHidden: document.querySelector('#telegramLogin').hidden,
			description: document.querySelector('#authDescription').textContent,
			hasInput: Boolean(document.querySelector('#loginForm input[type="password"]'))
		})`);
		check(viewport.name + ': shared-password-only is unchanged', state.passwordVisible && state.groupHidden && state.emailHidden && state.telegramHidden && state.hasInput, JSON.stringify(state));
		check(viewport.name + ': the shared-password copy is unchanged', state.description === 'Enter the shared remote access password to settle in.', JSON.stringify(state.description));
		await screenshot('after-password-only-' + viewport.name + '.png');
	}

	// Existing pending approval: check-on-entry must paint the card on the first
	// paint (both methods, Email default) and keep the 10 s poll running.
	await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
	meStatus = 'pending';
	meCalls.length = 0;
	await open('both');
	await waitFor(visible('#approvalPending'), 'pending card on first entry');
	const pendingState = await evaluate(`({
		pendingVisible: !document.querySelector('#approvalPending').hidden,
		formHidden: document.querySelector('#emailLogin').hidden,
		codeHidden: document.querySelector('#emailCode').hidden,
		heading: document.querySelector('#authHeading').textContent,
		emailChecked: document.querySelector('#methodEmail').getAttribute('aria-checked'),
		telegramHidden: document.querySelector('#telegramLogin').hidden
	})`);
	check('a pending approval paints on first entry without a re-submit', pendingState.pendingVisible && pendingState.formHidden && pendingState.codeHidden && pendingState.heading === 'Waiting for approval' && pendingState.emailChecked === 'true' && pendingState.telegramHidden, JSON.stringify(pendingState));
	const firstMe = meCalls.length;
	check('the first entry reads the approval endpoint once', firstMe === 1, String(firstMe));
	await sleep(11000);
	check('the pending card keeps polling every 10 s', meCalls.length > firstMe, String(meCalls.length) + ' reads after 11 s');
	await screenshot('after-pending-both-desktop.png');

	// Switching away and back must re-check and restore the card, never a blank form.
	await mouseClick('#methodTelegram');
	await waitFor(visible('#telegramLogin'), 'Telegram while pending');
	await mouseClick('#methodEmail');
	await sleep(400);
	const reEntry = await evaluate(`({
		pending: !document.querySelector('#approvalPending').hidden,
		formHidden: document.querySelector('#emailLogin').hidden,
		codeHidden: document.querySelector('#emailCode').hidden,
		heading: document.querySelector('#authHeading').textContent,
		emailChecked: document.querySelector('#methodEmail').getAttribute('aria-checked')
	})`);
	check('switching away and back restores the pending card', reEntry.pending && reEntry.formHidden && reEntry.codeHidden && reEntry.heading === 'Waiting for approval' && reEntry.emailChecked === 'true', JSON.stringify(reEntry));
	await screenshot('after-pending-reentry-desktop.png');
	meStatus = 'signed-out';

	// The old link is gone from the served DOM in every mode.
	await open('both');
	const oldLink = await evaluate(`Boolean(document.querySelector('#useEmailInstead'))`);
	check('no #useEmailInstead in the DOM', oldLink === false, String(oldLink));
	const footer = await evaluate(`document.querySelector('#authFooter').textContent`);
	check('the 30-day footer stays', footer === 'Stays signed in for 30 days. At home, no password is needed.', footer);
	const telegramPosts = posts.filter(route => route === '/api/auth/telegram/code').length;
	check('the Telegram code is requested only from the Telegram form', telegramPosts === 2, String(telegramPosts) + ' (one per viewport reset flow)');
} finally {
	server.closeAllConnections?.();
	server.close();
	child.kill();
	await sleep(300);
	try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

const failed = checks.filter(entry => !entry.pass);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exitCode = 1;
