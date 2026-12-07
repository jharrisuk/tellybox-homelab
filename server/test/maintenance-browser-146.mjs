/* Real-browser check for the release 146 maintenance warning window.
 *
 * The real index.html, styles and app.js are served with stubbed APIs and a
 * stubbed <video>. The fixture's maintenance state can be changed while the
 * page is open; the harness calls the real refreshMaintenance() entry point so
 * the 15-second polling result is exercised deterministically. No real stream,
 * no production host and no files outside the browser profile are touched.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const chromePath = [
	process.env.CHROME_PATH,
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	'/usr/bin/google-chrome',
	'/usr/bin/google-chrome-stable',
	'/usr/bin/chromium',
	'/usr/bin/chromium-browser',
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean).find(candidate => existsSync(candidate));
if (!chromePath) {
	console.log('SKIP: Chrome or Chromium was not found. Set CHROME_PATH to run the release 146 maintenance browser check.');
	process.exit(0);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const movie = { Id: 'fixture-movie', Name: 'Maintenance fixture film', Type: 'Movie', Source: 'local', RunTimeTicks: 7200 * 1e7, Artwork: '/fixture-poster.png', UserData: {} };
const DEFAULT_MESSAGE = 'Tellybox is down for maintenance. It will be back shortly.';

const fixture = {
	viewer: { local: true, home: false },
	maintenance: { enabled: false, active: false, scope: 'both', startsAt: 0, remainingMs: 0, message: DEFAULT_MESSAGE },
	playCalls: 0,
	sessions: [],
	stops: [],
	consoleErrors: []
};

function maintenanceBody(overrides = {}) {
	const next = { ...fixture.maintenance, ...overrides };
	const startsAt = Math.max(0, Number(next.startsAt) || 0);
	next.startsAt = startsAt;
	next.enabled = next.enabled === true;
	next.active = next.enabled && (startsAt === 0 || Date.now() >= startsAt);
	next.remainingMs = next.enabled && startsAt > Date.now() ? startsAt - Date.now() : 0;
	next.message = next.message || DEFAULT_MESSAGE;
	return next;
}

async function requestJson(request) {
	let raw = '';
	for await (const chunk of request) raw += chunk;
	try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

function sendJson(response, value, status = 200) {
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
	response.end(JSON.stringify(value));
}

async function handleApi(url, request, response) {
	const path = url.pathname;
	const method = request.method || 'GET';
	if (path === '/__fixture/maintenance' && method === 'POST') {
		const body = await requestJson(request);
		fixture.maintenance = maintenanceBody(body);
		sendJson(response, fixture.maintenance);
		return;
	}
	if (path === '/api/maintenance') { sendJson(response, maintenanceBody()); return; }
	if (path === '/api/capabilities') { sendJson(response, { canShare: false, playbackDefaults: { englishSubtitles: false, autoNext: false, skipIntros: false } }); return; }
	if (path === '/api/auth/status') { sendJson(response, { ...fixture.viewer, authenticated: true, person: null, email: null, localPlayback: null }); return; }
	if (path === '/api/auth/logout') { sendJson(response, { ok: true }); return; }
	if (path === '/api/status') { sendJson(response, { connected: true, features: { discover: false, comingSoon: false, live: false, recordings: false } }); return; }
	if (path === '/api/libraries') { sendJson(response, [{ Id: 'local-movies', Name: 'Films', CollectionType: 'movies' }]); return; }
	if (path === '/api/favourites' || path === '/api/favourites/home') { sendJson(response, { own: { id: 'me', name: 'My favourites', items: [] } }); return; }
	if (path === '/api/viewing-status') { sendJson(response, { blocked: false, remainingSeconds: null }); return; }
	if (path === '/api/web/items') { sendJson(response, { items: [movie], total: 1, genres: [] }); return; }
	if (path === '/api/web/home') { sendJson(response, { rows: [], featured: [] }); return; }
	if (path === '/api/web/releases' || path === '/api/web/releases/tv') { sendJson(response, { items: [] }); return; }
	if (/^\/api\/web\/items\/[^/]+\/next$/.test(path)) { sendJson(response, { status: 'complete', item: null, suggestions: [] }); return; }
	if (/^\/api\/web\/items\/[^/]+\/segments$/.test(path)) { sendJson(response, { segments: [] }); return; }
	if (path === '/api/play' && method === 'POST') {
		const body = await requestJson(request);
		fixture.playCalls += 1;
		fixture.sessions.push({ id: body.id, session: 'fixture-session-' + fixture.playCalls });
		sendJson(response, {
			session: 'fixture-session-' + fixture.playCalls,
			url: '/fixture-media.mp4',
			kind: 'direct',
			method: 'DirectPlay',
			live: false,
			audio: [],
			subtitles: [],
			subtitleIndex: -1,
			mediaRoute: 'direct',
		});
		return;
	}
	if (/^\/api\/sessions\/[^/]+$/.test(path) && method === 'POST') {
		const body = await requestJson(request);
		if (body.action === 'stop') fixture.stops.push(body.position || 0);
		sendJson(response, { ok: true });
		return;
	}
	if (path.startsWith('/api/web/art/') || path.startsWith('/images/')) {
		response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'no-store' });
		response.end(png);
		return;
	}
	if (path.startsWith('/api/')) { sendJson(response, {}); return; }
	sendJson(response, { error: 'Unconfigured fixture route: ' + path }, 404);
}

const contentTypes = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
};

const server = createServer(async (request, response) => {
	const url = new URL(request.url || '/', 'http://127.0.0.1');
	if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__fixture/')) {
		try { await handleApi(url, request, response); }
		catch (error) { if (!response.headersSent) sendJson(response, { error: error.message }, 500); }
		return;
	}
	if (url.pathname === '/fixture-media.mp4') {
		response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 0, 'Cache-Control': 'no-store' });
		response.end();
		return;
	}
	if (url.pathname === '/vendor/hls.min.js') {
		response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
		response.end('window.Hls = { isSupported: function () { return false; }, Events: {}, ErrorTypes: {} };');
		return;
	}
	const mapped = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
	const file = join(publicDirectory, mapped);
	if (!file.startsWith(publicDirectory) || !existsSync(file)) {
		if (extname(url.pathname) === '.png') {
			response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'no-store' });
			response.end(png);
			return;
		}
		if (extname(url.pathname) === '.svg') {
			response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
			response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
			return;
		}
		response.writeHead(404, { 'Content-Type': 'text/plain' });
		response.end('not found');
		return;
	}
	response.writeHead(200, { 'Content-Type': contentTypes[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
	response.end(readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;

const profile = mkdtempSync(join(tmpdir(), 'tellybox-maintenance-146-'));
const child = spawn(chromePath, [
	'--headless=new',
	'--disable-gpu',
	'--hide-scrollbars',
	'--no-first-run',
	'--no-default-browser-check',
	'--disable-extensions',
	'--autoplay-policy=no-user-gesture-required',
	...(process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
	'--remote-debugging-port=0',
	'--user-data-dir=' + profile,
	'about:blank',
], { stdio: 'ignore' });

async function targetFor(port) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
			const page = list.find(entry => entry.type === 'page');
			if (page) return page;
		} catch {}
		await sleep(100);
	}
	throw new Error('Chrome target unavailable');
}

async function connect(targetValue) {
	const socket = new WebSocket(targetValue.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
	let id = 0;
	const pending = new Map();
	const eventListeners = new Map();
	socket.onmessage = event => {
		const message = JSON.parse(event.data);
		if (message.id && pending.has(message.id)) {
			const { resolve, reject } = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) reject(new Error(JSON.stringify(message.error)));
			else resolve(message.result);
		} else if (message.method) {
			for (const listener of eventListeners.get(message.method) || []) listener(message.params);
		}
	};
	return {
		socket,
		send: (method, params = {}) => new Promise((resolve, reject) => {
			const messageId = ++id;
			pending.set(messageId, { resolve, reject });
			socket.send(JSON.stringify({ id: messageId, method, params }));
		}),
		on: (method, listener) => {
			const listeners = eventListeners.get(method) || [];
			listeners.push(listener);
			eventListeners.set(method, listeners);
		},
	};
}

const results = { checks: {}, failures: [] };
try {
	let port = 0;
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const file = join(profile, 'DevToolsActivePort');
		if (existsSync(file)) {
			port = Number(readFileSync(file, 'utf8').split(/\r?\n/)[0]);
			if (port) break;
		}
		await sleep(100);
	}
	const { send, on, socket } = await connect(await targetFor(port));
	on('Runtime.exceptionThrown', params => {
		const value = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text;
		if (value) fixture.consoleErrors.push(String(value).split('\n')[0]);
	});
	on('Runtime.consoleAPICalled', params => {
		if (params?.type !== 'error') return;
		const text = (params.args || []).map(argument => argument.value ?? argument.description ?? '').join(' ');
		if (text) fixture.consoleErrors.push(text.split('\n')[0]);
	});
	await send('Page.enable');
	await send('Runtime.enable');
	await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

	const evaluate = async expression => {
		const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
		if (result.exceptionDetails) {
			const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
			throw new Error(description.split('\n')[0]);
		}
		return result.result.value;
	};
	const waitFor = async (expression, timeout = 8000, label = expression) => {
		const deadline = Date.now() + timeout;
		let last = null;
		while (Date.now() < deadline) {
			try {
				last = await evaluate(expression);
				if (last) return last;
			} catch (error) { last = error.message; }
			await sleep(50);
		}
		throw new Error('Timed out waiting for ' + label + ' (last: ' + JSON.stringify(last) + ')');
	};
	const check = async (name, fn) => {
		try {
			const detail = await fn();
			results.checks[name] = detail === undefined ? true : detail;
		} catch (error) {
			results.checks[name] = { error: error.message };
			results.failures.push(name);
		}
	};
	const setMaintenance = overrides => evaluate(`(async () => {
		const response = await fetch('/__fixture/maintenance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(overrides))} });
		return response.json();
	})()`);
	const refresh = () => evaluate('refreshMaintenance()');
	const playerOpen = () => evaluate("document.querySelector('#player').open");
	const warningCard = () => evaluate(`(() => {
		const node = document.querySelector('#maintenanceWarning');
		return node ? { text: node.querySelector('p')?.textContent || '', dismiss: node.querySelector('button')?.textContent || '' } : null;
	})()`);
	const bodyBanner = () => evaluate(`(() => {
		const node = document.querySelector('#maintenanceBanner');
		return node ? node.textContent : null;
	})()`);

	// Boot with a warning already armed: the one status read after auth must
	// paint the page banner even before any player exists. Load once so the
	// fixture origin exists, arm the window, then reload.
	await send('Page.navigate', { url: origin + '/' });
	await waitFor("document.readyState === 'complete' && typeof refreshMaintenance === 'function'", 12000, 'app.js load');
	await setMaintenance({ enabled: true, scope: 'local', startsAt: Date.now() + 10 * 60000 });
	await send('Page.reload');
	await waitFor("document.readyState === 'complete' && typeof refreshMaintenance === 'function'", 12000, 'app.js reload');
	await waitFor("document.querySelector('#bootOverlay') && document.querySelector('#bootOverlay').hidden", 12000, 'boot complete');

	await check('boot paints the warning for an in-scope viewer', async () => {
		const text = await waitFor("(() => document.querySelector('#maintenanceBanner')?.textContent || '')()", 6000, 'boot maintenance banner');
		if (!/^Maintenance in \d+ minutes\. Playback will stop\.$/.test(text)) throw new Error('unexpected boot banner: ' + text);
		if (await playerOpen()) throw new Error('the player must not open on boot');
		return text;
	});

	await check('remote-only maintenance does not warn a home viewer', async () => {
		await setMaintenance({ enabled: true, scope: 'remote', startsAt: Date.now() + 10 * 60000, message: '' });
		await refresh();
		await sleep(150);
		if (await bodyBanner() !== null) throw new Error('a remote-only warning reached a home viewer');
		if (await warningCard() !== null) throw new Error('a remote-only warning card reached a home viewer');
		return true;
	});

	await check('turning the warning off removes the boot banner', async () => {
		await setMaintenance({ enabled: false, scope: 'both', startsAt: 0, message: '' });
		await refresh();
		await waitFor("!document.querySelector('#maintenanceBanner')", 4000, 'banner removal');
		return true;
	});

	// Stub <video> exactly as the still-watching harness does, so playback can
	// start without a decoder or a real stream.
	await evaluate(`(() => {
		const video = document.querySelector('#video');
		const media = window.__media = { paused: true, ended: false, seeking: false, readyState: 4, duration: 7200, currentTime: 0, src: '' };
		Object.defineProperty(video, 'paused', { configurable: true, get: () => media.paused });
		Object.defineProperty(video, 'ended', { configurable: true, get: () => media.ended });
		Object.defineProperty(video, 'seeking', { configurable: true, get: () => media.seeking });
		Object.defineProperty(video, 'readyState', { configurable: true, get: () => media.readyState });
		Object.defineProperty(video, 'duration', { configurable: true, get: () => media.duration });
		Object.defineProperty(video, 'currentTime', { configurable: true, get: () => media.currentTime, set: value => { media.currentTime = Number(value) || 0; } });
		Object.defineProperty(video, 'currentSrc', { configurable: true, get: () => media.src });
		Object.defineProperty(video, 'src', { configurable: true, get: () => media.src, set: value => { media.src = String(value); } });
		const remove = video.removeAttribute.bind(video);
		video.removeAttribute = name => { if (name === 'src') media.src = ''; remove(name); };
		video.load = () => {};
		video.play = () => { media.paused = false; media.ended = false; video.dispatchEvent(new Event('playing')); return Promise.resolve(); };
		video.pause = () => { if (media.paused) return; media.paused = true; video.dispatchEvent(new Event('pause')); };
		return true;
	})()`);

	await check('playback starts and arms the 15-second watch', async () => {
		await evaluate(`startPlayback(${JSON.stringify(movie)}, 0, false)`);
		await waitFor("document.querySelector('#player').open", 8000, 'player open');
		const state = await evaluate(`(() => ({ timer: maintenanceTimer !== null, poll: MAINTENANCE_POLL_MS, session: Boolean(state.session) }))()`);
		if (!state.timer) throw new Error('the maintenance watch is not running while the player is open');
		if (state.poll !== 15000) throw new Error('unexpected poll interval: ' + state.poll);
		if (!state.session) throw new Error('no playback session was established');
		return state;
	});

	await check('the warning is a non-blocking card inside the player', async () => {
		await setMaintenance({ enabled: true, scope: 'local', startsAt: Date.now() + 10 * 60000 });
		await refresh();
		const card = await waitFor("(() => { const n = document.querySelector('#maintenanceWarning'); return n ? { text: n.querySelector('p')?.textContent || '', dismiss: n.querySelector('button')?.textContent || '' } : null; })()", 5000, 'player warning card');
		if (!/^Maintenance in \d+ minutes\. Playback will stop\.$/.test(card.text)) throw new Error('unexpected card copy: ' + card.text);
		if (card.dismiss !== 'Dismiss') throw new Error('Dismiss is missing: ' + card.dismiss);
		if (!(await playerOpen())) throw new Error('the warning closed the player');
		if (!(await evaluate('Boolean(state.session)'))) throw new Error('the warning stopped playback early');
		return card;
	});

	await check('Dismiss hides the card for this session only', async () => {
		await evaluate("document.querySelector('#maintenanceWarning button').click()");
		await waitFor("!document.querySelector('#maintenanceWarning')", 3000, 'card dismissal');
		await refresh();
		await sleep(200);
		if (await warningCard() !== null) throw new Error('the dismissed card came back on the next poll');
		if (!(await playerOpen())) throw new Error('dismiss closed the player');
		return true;
	});

	await check('an active window saves resume, stops playback and never reopens', async () => {
		await evaluate('__media.currentTime = 42');
		const playsBefore = fixture.playCalls;
		await setMaintenance({ enabled: true, scope: 'local', startsAt: Date.now() - 1000, message: 'Back at 3pm.' });
		await refresh();
		await waitFor("!document.querySelector('#player').open", 6000, 'player close on activation');
		await waitFor("(() => { const o = document.querySelector('#bootOverlay'); return o && !o.hidden; })()", 4000, 'maintenance screen');
		await sleep(700);
		const state = await evaluate(`(() => ({
			overlay: document.querySelector('#bootOverlay').querySelector('.boot-overlay-text')?.textContent || '',
			player: document.querySelector('#player').open,
			progress: Number(localStorage.getItem('jimbo-progress-fixture-movie')) || 0,
			warning: Boolean(document.querySelector('#maintenanceWarning')),
			banner: Boolean(document.querySelector('#maintenanceBanner'))
		}))()`);
		if (state.overlay !== 'Back at 3pm.') throw new Error('custom maintenance message was not shown: ' + state.overlay);
		if (state.player) throw new Error('the player reopened or stayed open');
		if (state.progress < 40) throw new Error('resume progress was not saved: ' + state.progress);
		if (state.warning || state.banner) throw new Error('a warning notice survived activation');
		if (fixture.playCalls !== playsBefore) throw new Error('activation started another stream');
		if (fixture.stops.length === 0) throw new Error('the server session was never stopped');
		if (!fixture.stops.some(position => position >= 40)) throw new Error('the stop did not carry the resume position: ' + JSON.stringify(fixture.stops));
		return { ...state, playsBefore, playsAfter: fixture.playCalls, stops: fixture.stops.slice() };
	});
} finally {
	try { child.kill(); } catch {}
	try { server.close(); } catch {}
	await sleep(300);
	rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

if (fixture.consoleErrors.length) results.consoleErrors = fixture.consoleErrors.slice(0, 8);
console.log(JSON.stringify(results, null, 2));
if (results.failures.length) process.exitCode = 1;
