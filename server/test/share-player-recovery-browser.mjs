/* Real-browser checks for the share page recovery fixes.
 *
 * Serves the actual public/share-player.html, share-player.js and
 * share-player.css against a stub share session API, with a stubbed <video>
 * element so no stream is ever fetched. It never touches production and writes
 * no files outside a temporary Chrome profile.
 *
 * Covered:
 *  1. Autoplay blocked: the loading cover is hidden and the play control is
 *     visible, enabled, labelled, attention-styled and focused (no session is
 *     re-created for the tap).
 *  3. Native/direct failure: the button becomes "Try playback again" and the
 *     retry request carries compatibility=true (play(true)), not the identical
 *     failing stream.
 *  2. Error text: an uncoded server failure shows only generic copy (no raw
 *     ffmpeg/URL/exception text); a known viewer-facing code keeps its
 *     written-for-viewers message.
 *
 * Run: node test/share-player-recovery-browser.mjs
 * Skips cleanly when Chrome is not installed.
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
	console.log('SKIP: Chrome or Chromium was not found. Set CHROME_PATH to run the share-page recovery browser check.');
	process.exit(0);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sharePath = '/share/fixturelink';

const fixture = { playMode: 'ok', playRequests: [], sessionActions: [], consoleErrors: [] };
let sessionCounter = 0;

async function requestJson(request) {
	let raw = '';
	for await (const chunk of request) raw += chunk;
	try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}
function sendJson(response, value, status = 200) {
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
	response.end(JSON.stringify(value));
}

async function handleShareApi(url, request, response) {
	const route = url.pathname.slice(sharePath.length) || '/';
	const method = request.method || 'GET';
	if (route === '/info' && method === 'GET') {
		sendJson(response, { title: 'Fixture shared film', overview: 'A fixture shared with you.', type: 'Movie', expires: Date.now() + 3600000 });
		return;
	}
	if (route === '/play' && method === 'POST') {
		const body = await requestJson(request);
		fixture.playRequests.push(body);
		if (fixture.playMode === 'rawfail') { sendJson(response, { error: 'ffmpeg exited unexpectedly while reading http://upstream.internal:8080/segments/x.ts TypeError: demuxer rejected input' }, 500); return; }
		if (fixture.playMode === 'timeout') { sendJson(response, { error: 'Playback was paused for 10 minutes. Your place was saved; choose the title again to resume.', code: 'PAUSED_TIMEOUT' }, 409); return; }
		sessionCounter += 1;
		sendJson(response, { session: 'fixture-session-' + sessionCounter, url: '/fixture-media.mp4', kind: 'direct', live: false, audio: [], subtitles: [] });
		return;
	}
	if (/^\/session\/[^/]+$/.test(route) && method === 'POST') {
		const body = await requestJson(request);
		fixture.sessionActions.push({ session: route.split('/').pop(), action: body.action, position: body.position });
		sendJson(response, { ok: true });
		return;
	}
	sendJson(response, { error: 'Unconfigured fixture route: ' + route }, 404);
}

const contentTypes = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
};
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';

const server = createServer(async (request, response) => {
	const url = new URL(request.url || '/', 'http://127.0.0.1');
	if (url.pathname.startsWith(sharePath + '/')) {
		try { await handleShareApi(url, request, response); }
		catch (error) { if (!response.headersSent) sendJson(response, { error: error.message }, 500); }
		return;
	}
	if (url.pathname === '/fixture-media.mp4') {
		response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 0, 'Cache-Control': 'no-store' });
		response.end();
		return;
	}
	if (url.pathname === '/share-hls.js') {
		response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
		response.end('window.Hls = { isSupported: function () { return false; }, Events: {} };');
		return;
	}
	const mapped = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
	const file = join(publicDirectory, mapped);
	if (!file.startsWith(publicDirectory) || !existsSync(file)) {
		if (extname(url.pathname) === '.svg') { response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); response.end(svg); return; }
		response.writeHead(404, { 'Content-Type': 'text/plain' });
		response.end('not found');
		return;
	}
	response.writeHead(200, { 'Content-Type': contentTypes[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
	response.end(readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;

const profile = mkdtempSync(join(tmpdir(), 'tellybox-share-recovery-'));
const child = spawn(chromePath, [
	'--headless=new',
	'--disable-gpu',
	'--hide-scrollbars',
	'--no-first-run',
	'--no-default-browser-check',
	'--disable-extensions',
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

const results = { fixtureOnly: true, checks: {}, failures: [] };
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
	await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1200, deviceScaleFactor: 1, mobile: false });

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

	// Replaces the <video> element with an instrumented stub. __blockPlay makes
	// video.play() reject with NotAllowedError, the same shape a phone browser
	// uses when autoplay is blocked; setting src dispatches loadedmetadata.
	const installVideoStub = blockPlay => evaluate(`(() => {
		const video = document.getElementById('video');
		const media = window.__media = { paused: true, readyState: 0, currentTime: 0, src: '', blockPlay: ${blockPlay ? 'true' : 'false'} };
		Object.defineProperty(video, 'paused', { configurable: true, get: () => media.paused });
		Object.defineProperty(video, 'readyState', { configurable: true, get: () => media.readyState });
		Object.defineProperty(video, 'currentTime', { configurable: true, get: () => media.currentTime, set: value => { media.currentTime = Number(value) || 0; } });
		Object.defineProperty(video, 'currentSrc', { configurable: true, get: () => media.src });
		Object.defineProperty(video, 'seekable', { configurable: true, get: () => ({ length: 0 }) });
		Object.defineProperty(video, 'src', { configurable: true, get: () => media.src, set: value => {
			media.src = String(value);
			setTimeout(() => { media.readyState = 4; video.dispatchEvent(new Event('loadedmetadata')); }, 0);
		} });
		const remove = video.removeAttribute.bind(video);
		video.removeAttribute = name => { if (name === 'src') media.src = ''; remove(name); };
		video.load = () => {};
		video.play = () => {
			if (media.blockPlay) return Promise.reject(new DOMException('play() failed because the user did not interact with the document first.', 'NotAllowedError'));
			media.paused = false;
			video.dispatchEvent(new Event('playing'));
			return Promise.resolve();
		};
		video.pause = () => { media.paused = true; };
		return true;
	})()`);
	const loadSharePage = async () => {
		await send('Page.navigate', { url: origin + sharePath });
		await waitFor("document.readyState === 'complete' && typeof play === 'function' && document.getElementById('status').textContent.indexOf('No login needed') >= 0 && !document.getElementById('play').disabled", 12000, 'share page ready');
	};

	await loadSharePage();

	// Fix 1 — autoplay blocked must not leave the viewer behind the cover.
	await check('blocked autoplay hides the cover and presents a focused play control', async () => {
		await installVideoStub(true);
		await evaluate("document.getElementById('play').click()");
		await waitFor("document.getElementById('shareLoading').hidden === true && document.getElementById('play').classList.contains('share-play-attention')", 6000, 'blocked-autoplay settle');
		const state = await evaluate(`(() => {
			const control = document.getElementById('play');
			return {
				coverHidden: document.getElementById('shareLoading').hidden,
				controlVisible: !control.hidden,
				controlEnabled: !control.disabled,
				label: control.textContent.trim(),
				focused: document.activeElement === control,
				status: document.getElementById('status').textContent,
			};
		})()`);
		if (!state.coverHidden) throw new Error('the loading cover stayed visible');
		if (!state.controlVisible || !state.controlEnabled) throw new Error('the play control was not visible and enabled: ' + JSON.stringify(state));
		if (state.label !== '▶ Play now') throw new Error('unexpected blocked-autoplay label: ' + state.label);
		if (!state.focused) throw new Error('the play control did not receive focus');
		if (!/one tap/i.test(state.status)) throw new Error('status did not explain the single tap: ' + state.status);
		if (fixture.playRequests.length !== 1) throw new Error('exactly one /play request was expected for the first attempt');
		return state;
	});

	await check('the single tap starts the loaded media without a new session', async () => {
		const playsBefore = fixture.playRequests.length;
		await evaluate("window.__media.blockPlay = false; document.getElementById('play').click()");
		await waitFor("document.getElementById('status').textContent === 'Enjoy watching'", 6000, 'playing state after tap');
		const state = await evaluate(`(() => ({
			status: document.getElementById('status').textContent,
			coverHidden: document.getElementById('shareLoading').hidden,
			controlHidden: document.getElementById('play').hidden,
			attention: document.getElementById('play').classList.contains('share-play-attention'),
		}))()`);
		if (!state.coverHidden) throw new Error('cover stayed visible after the tap started playback');
		if (!state.controlHidden) throw new Error('the play control stayed visible after playback started');
		if (state.attention) throw new Error('the attention highlight stayed on after the tap');
		if (fixture.playRequests.length !== playsBefore) throw new Error('the tap re-requested a stream instead of playing the loaded media');
		return state;
	});

	// Fix 3 — a native/direct failure must retry through play(true).
	await check('a media error rebinds the button to a compatibility retry', async () => {
		await evaluate("document.getElementById('video').dispatchEvent(new Event('error'))");
		await waitFor("document.getElementById('play').textContent.trim() === 'Try playback again' && !document.getElementById('play').hidden", 4000, 'compatibility retry button');
		const label = await evaluate("document.getElementById('play').textContent.trim()");
		if (label !== 'Try playback again') throw new Error('unexpected retry label: ' + label);
	});
	// The retry must go through play(true): a fresh /play with compatibility=true.
	// Wait on the recorded requests rather than the UI, because the final status
	// is "Ready to watch" or "Enjoy watching" depending on event ordering.
	const waitForPlays = async count => {
		const deadline = Date.now() + 8000;
		while (fixture.playRequests.length < count && Date.now() < deadline) await sleep(50);
		if (fixture.playRequests.length < count) throw new Error('only ' + fixture.playRequests.length + ' /play requests arrived (wanted ' + count + ')');
		const startedDeadline = Date.now() + 4000;
		while (fixture.sessionActions.filter(action => action.action === 'start').length < count && Date.now() < startedDeadline) await sleep(50);
		await sleep(200);
	};
	await check('clicking the retry requests a compatibility stream, not the identical URL', async () => {
		const playsBefore = fixture.playRequests.length;
		await evaluate("document.getElementById('play').click()");
		await waitForPlays(playsBefore + 1);
		const state = await evaluate("(() => ({ hidden: document.getElementById('play').hidden, status: document.getElementById('status').textContent }))()");
		if (!state.hidden) throw new Error('the retry attempt did not finish and hide the button: ' + JSON.stringify(state));
		return state;
	});
	{
		const bodies = fixture.playRequests;
		results.checks['first play requested the normal stream'] = bodies.length >= 1 && bodies[0].compatibility === false;
		results.checks['retry play requested compatibility=true'] = bodies.length >= 2 && bodies[1].compatibility === true;
		if (!(bodies.length >= 2 && bodies[0].compatibility === false && bodies[1].compatibility === true)) {
			results.failures.push('first play requested the normal stream');
			results.failures.push('retry play requested compatibility=true');
		}
	}

	// Fix 2 — raw server exception text must never reach the viewer.
	fixture.playMode = 'rawfail';
	await loadSharePage();
	await installVideoStub(false);
	await check('an uncoded server failure shows only generic copy', async () => {
		await evaluate("document.getElementById('play').click()");
		await waitFor("document.getElementById('status').textContent === 'This title could not be played. Try again.'", 6000, 'generic failure copy');
		const state = await evaluate(`(() => ({
			status: document.getElementById('status').textContent,
			coverHidden: document.getElementById('shareLoading').hidden,
			playVisible: !document.getElementById('play').hidden,
		}))()`);
		if (state.status !== 'This title could not be played. Try again.') throw new Error('generic copy missing: ' + state.status);
		if (/ffmpeg|http|TypeError|Error/i.test(state.status)) throw new Error('raw internals leaked into the status: ' + state.status);
		if (!state.coverHidden || !state.playVisible) throw new Error('failure did not settle the cover and button: ' + JSON.stringify(state));
		return state;
	});

	// Fix 2 — a known viewer-facing code keeps its written-for-viewers message.
	fixture.playMode = 'timeout';
	await loadSharePage();
	await installVideoStub(false);
	await check('a PAUSED_TIMEOUT keeps its user-facing message', async () => {
		await evaluate("document.getElementById('play').click()");
		await waitFor("document.getElementById('status').textContent.indexOf('Your place was saved') >= 0", 6000, 'coded message shown');
		return evaluate("document.getElementById('status').textContent");
	});

	results.requests = { playRequests: fixture.playRequests.map(body => ({ compatibility: body.compatibility, position: body.position })), sessionActions: fixture.sessionActions };
	results.consoleErrors = fixture.consoleErrors;
	const ready = results.failures.length === 0 && fixture.consoleErrors.length === 0;
	results.ready = ready;
	console.log(JSON.stringify(results, null, 2));
	process.exitCode = ready ? 0 : 1;
	socket.close();
} finally {
	child.kill();
	await sleep(700);
	try { rmSync(profile, { recursive: true, force: true }); } catch {}
	server.closeAllConnections();
	server.close();
}
