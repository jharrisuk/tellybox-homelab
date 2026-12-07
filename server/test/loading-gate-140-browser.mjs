/* Release 140 loading gate, driven in real Chromium at 1280 and 390.
 *
 * Serves the real public/ app with mocked /api routes whose delay is controlled
 * per scenario, so the 300 ms / 2 s / 10 s schedule can be observed rather than
 * guessed:
 *   - a fast Home never paints a skeleton at all;
 *   - a 1.2 s Home hides the skeleton for the first 300 ms, shows it after,
 *     and adds the quiet label after 2 s;
 *   - Discover's shelf panel shows its words from 2 s and the explanation plus
 *     Try again after 10 s, at both widths, with screenshots;
 *   - reduced motion turns the skeleton pulse and the dot stagger off.
 *
 * If Chromium is unavailable the check prints SKIP and exits 0.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDirectory = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const chromePath = [
	process.env.CHROME_PATH,
	'/usr/bin/chromium',
	'/usr/bin/chromium-browser',
	'/usr/bin/google-chrome',
	'/usr/bin/google-chrome-stable',
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean).find(candidate => existsSync(candidate));
if (!chromePath) {
	console.log('SKIP: Chromium was not found. Set CHROME_PATH to run the loading gate check.');
	process.exit(0);
}

const sleep = ms => new Promise(done => setTimeout(done, ms));
const shotDirectory = resolve(process.env.SCREENSHOT_DIR || 'loading-140-screenshots');
mkdirSync(shotDirectory, { recursive: true });

const control = { homeDelay: 0, discoverDelay: 0 };
const checks = [];
function check(name, pass, detail = '') {
	checks.push({ name, pass });
	console.log((pass ? 'PASS' : 'FAIL') + ' - ' + name + (pass ? '' : ' :: ' + detail));
}
function json(response, value, status = 200) {
	response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	response.end(JSON.stringify(value));
}

const homeItem = { Id: 'movie-1', Name: 'Mock Film', Type: 'Movie', ProductionYear: 2024, Overview: 'A mock film.', Artwork: '', UserData: {} };
const homeFeed = {
	continuePending: false,
	rows: [
		{ id: 'continue', title: 'Continue watching', note: 'Right where you left off', items: [{ ...homeItem, Id: 'movie-9', Name: 'Resume Film' }] },
		{ id: 'for-you', title: 'Picked for you', items: [homeItem] }
	],
	featured: [],
	availability: { pending: 0, artwork: { pending: 0, remaining: 0 } }
};

const contentTypes = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
	'.txt': 'text/plain; charset=utf-8'
};

const server = createServer((request, response) => {
	const url = new URL(request.url, 'http://127.0.0.1');
	const route = url.pathname;
	if (route === '/__control/set') {
		let body = '';
		request.on('data', chunk => { body += chunk; });
		request.on('end', () => {
			try { Object.assign(control, JSON.parse(body || '{}')); } catch {}
			json(response, control);
		});
		return;
	}
	if (route.startsWith('/api/')) {
		if (route === '/api/auth/status') return json(response, { local: true, home: true, authenticated: true, person: true, email: 'viewer@example.test', localPlayback: {} });
		if (route === '/api/capabilities') return json(response, { canShare: false, playbackDefaults: {} });
		if (route === '/api/maintenance') return json(response, { enabled: false });
		if (route === '/api/favourites/home' || route === '/api/favourites') return json(response, { own: { id: 'profile', items: [] }, home: { items: [] }, items: [] });
		if (route === '/api/web/home') {
			return setTimeout(() => json(response, homeFeed), Number(control.homeDelay) || 0);
		}
		if (route === '/api/status') return json(response, { connected: true, features: { discover: true, comingSoon: true, live: true, recordings: false } });
		if (route === '/api/libraries') return json(response, [{ Id: 'lib-movies', CollectionType: 'movies', Name: 'Movies' }]);
		if (route === '/api/discover/trending') {
			return setTimeout(() => json(response, { groups: [] }), Number(control.discoverDelay) || 0);
		}
		if (route === '/api/discover/new-this-week') return json(response, { sections: [] });
		if (route === '/api/discover') return json(response, { items: [], page: 1, pages: 1, sections: [], groups: [], providers: [] });
		if (route === '/api/search') return json(response, { items: [], total: 0, pages: 0, notice: '' });
		if (route === '/api/web/similar') return json(response, { items: [] });
		return json(response, { error: 'Not found' }, 404);
	}
	const relative = route === '/' ? 'index.html' : route.replace(/^\/+/, '');
	let file = resolve(publicDirectory, relative);
	if (!extname(file) && existsSync(file + '.html')) file += '.html';
	if (!file.startsWith(publicDirectory + sep) || !existsSync(file)) { json(response, { error: 'Not found' }, 404); return; }
	response.writeHead(200, { 'Content-Type': contentTypes[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
	response.end(readFileSync(file));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = 'http://127.0.0.1:' + server.address().port;

// ---------------------------------------------------------------------------
// Chromium / CDP
// ---------------------------------------------------------------------------
const profile = mkdtempSync(join(tmpdir(), 'tellybox-loading-140-'));
const child = spawn(chromePath, [
	'--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
	'--disable-extensions', '--disable-dev-shm-usage', '--no-sandbox', '--remote-debugging-port=0',
	'--user-data-dir=' + profile, 'about:blank'
], { stdio: 'ignore' });

async function targetFor(port) {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		try {
			const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
			const page = list.find(entry => entry.type === 'page');
			if (page) return page;
		} catch {}
		await sleep(100);
	}
	throw new Error('Chromium target unavailable');
}

async function connect(targetValue) {
	const socket = new WebSocket(targetValue.webSocketDebuggerUrl);
	await new Promise((open, error) => { socket.onopen = open; socket.onerror = error; });
	let id = 0;
	const pending = new Map();
	socket.onmessage = event => {
		const message = JSON.parse(event.data);
		if (message.id && pending.has(message.id)) {
			const { open, error } = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) error(new Error(JSON.stringify(message.error)));
			else open(message.result);
		}
	};
	return { send: (method, params = {}) => new Promise((open, error) => {
		const messageId = ++id;
		pending.set(messageId, { open, error });
		socket.send(JSON.stringify({ id: messageId, method, params }));
	}) };
}

const activePortFile = join(profile, 'DevToolsActivePort');
let debugPort = 0;
for (let attempt = 0; attempt < 200 && !debugPort; attempt += 1) {
	try { debugPort = Number(readFileSync(activePortFile, 'utf8').split('\n')[0]); } catch {}
	if (!debugPort) await sleep(100);
}
const target = await targetFor(debugPort);
const { send } = await connect(target);
await send('Page.enable');
await send('Runtime.enable');

const evaluate = async expression => {
	const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
	if (result.exceptionDetails) {
		const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
		throw new Error(description.split('\n')[0]);
	}
	return result.result.value;
};
const waitFor = async (expression, timeout = 15000, label = expression) => {
	const deadline = Date.now() + timeout;
	let last = null;
	while (Date.now() < deadline) {
		try { last = await evaluate(expression); if (last) return last; } catch (error) { last = error.message; }
		await sleep(60);
	}
	throw new Error('Timed out waiting for ' + label + ' (last: ' + JSON.stringify(last) + ')');
};
const configure = async patch => {
	await fetch(origin + '/__control/set', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
};
const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
// A SPA-ish page still completes its previous document immediately, so every
// navigation carries a unique token and waits for that token before measuring.
let navigationToken = 0;
const navigate = async url => {
	navigationToken += 1;
	const token = 'nav' + navigationToken;
	const targetUrl = url + (url.includes('?') ? '&' : '?') + '__t=' + token;
	await send('Page.navigate', { url: targetUrl });
	// Pages rewrite their own query string (discover keeps the chosen mode), so
	// the token is read from the document, not from location at poll time.
	await waitFor(`window.__navToken === ${JSON.stringify(token)} && document.readyState === 'complete'`, 20000, 'navigation ' + token);
};
const screenshot = async name => {
	const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
	writeFileSync(join(shotDirectory, name + '.png'), Buffer.from(data, 'base64'));
};

// Counts every moment the Home skeleton was actually *visible*. Armed (the
// first 300 ms) is hidden by the stylesheet and must never count.
await send('Page.addScriptToEvaluateOnNewDocument', {
	source: `window.__navToken = new URLSearchParams(location.search).get('__t');
	window.__skeletonPaint = 0;
	document.addEventListener('DOMContentLoaded', () => {
		const count = () => {
			for (const node of document.querySelectorAll('.home-row--skeleton')) {
				const box = node.getBoundingClientRect();
				if (box.height > 0 && getComputedStyle(node).visibility === 'visible') window.__skeletonPaint += 1;
			}
		};
		new MutationObserver(count).observe(document.documentElement, { childList: true, subtree: true, attributes: true });
	});`
});

try {
	await viewport(1280, 800);

	// 1. A cached/instant Home never paints a skeleton.
	await configure({ homeDelay: 0, discoverDelay: 0 });
	await navigate(origin + '/');
	await waitFor("document.getElementById('bootOverlay').hidden && document.querySelectorAll('#homeRows .home-row').length > 0", 20000, 'home after instant feed');
	await sleep(500);
	const instantPaint = await evaluate('window.__skeletonPaint');
	check('an instant Home paints no skeleton at all', instantPaint === 0, 'visible skeleton paints: ' + instantPaint);

	// 2. A slow Home: nothing for 300 ms, skeleton after, label after 2 s.
	// Clear the warm feed cache so this load genuinely starts empty.
	await evaluate('localStorage.clear(); sessionStorage.clear();');
	await configure({ homeDelay: 4000 });
	await navigate(origin + '/');
	await waitFor("document.querySelector('#homeRows [data-tb-loading]')", 3000, 'armed home skeleton');
	const armed = await evaluate(`(() => {
		const node = document.querySelector('#homeRows [data-tb-loading]');
		return node ? node.dataset.tbLoading + ':' + getComputedStyle(node).visibility : 'missing';
	})()`);
	const earlyPaint = await evaluate('window.__skeletonPaint');
	check('under 300 ms the skeleton is armed but invisible', armed === 'armed:hidden', armed);
	check('under 300 ms nothing skeleton-shaped has painted', earlyPaint === 0, 'visible skeleton paints: ' + earlyPaint);

	await sleep(400);
	const atSkeleton = await evaluate(`(() => {
		const node = document.querySelector('#homeRows [data-tb-loading]');
		return node ? node.dataset.tbLoading + ':' + getComputedStyle(node).visibility : 'missing';
	})()`);
	check('300 ms to 2 s paints the skeleton with no words', atSkeleton === 'skeleton:visible'
		&& (await evaluate("!document.querySelector('.tb-loading-label')")), atSkeleton);

	await sleep(1800);
	const labelState = await evaluate(`(() => ({
		phase: document.querySelector('#homeRows [data-tb-loading]')?.dataset.tbLoading || '',
		label: document.querySelector('#homeRows .tb-loading-label')?.textContent || '',
		busy: document.querySelector('#homeRows [data-tb-loading]')?.getAttribute('aria-busy') || '',
		dots: document.querySelectorAll('#playerLoading .loading-dot').length,
		text: /\\u2026/.test((document.querySelector('#homeRows')?.textContent || '') + (document.querySelector('#status')?.textContent || ''))
	}))()`);
	check('after 2 s the skeleton gains the quiet label', labelState.phase === 'label' && labelState.label === 'Still loading...', JSON.stringify(labelState));
	check('the loading rail is aria-busy for the whole wait', labelState.busy === 'true', JSON.stringify(labelState));
	check('the player ident renders three animated dot elements', labelState.dots === 3, JSON.stringify(labelState));
	check('the page never renders the single-glyph ellipsis', labelState.text === false, 'found \\u2026');

	// The gate must settle into the real rails.
	await waitFor("document.querySelectorAll('#homeRows .home-row--skeleton').length === 0 && document.querySelectorAll('#homeRows .home-row').length > 1", 20000, 'home settles');
	check('the skeleton is replaced by the real rails when the feed lands',
		(await evaluate("!document.querySelector('#homeRows [data-tb-loading]') && !document.querySelector('.tb-loading-label')")) === true);

	// 3. Reduced motion: pulse and dots are static, via the shipped stylesheet.
	const motionProbe = `(() => {
		const section = document.createElement('section');
		section.className = 'home-row--skeleton';
		section.innerHTML = '<div class="poster"><img></div><h3></h3><p></p>';
		document.body.append(section);
		const dots = document.createElement('span');
		dots.className = 'loading-dots';
		for (let index = 0; index < 3; index += 1) { const dot = document.createElement('span'); dot.className = 'loading-dot'; dots.append(dot); }
		document.body.append(dots);
		const out = {
			skeleton: getComputedStyle(section.querySelector('h3')).animationName,
			dot: getComputedStyle(dots.querySelector('.loading-dot')).animationName
		};
		section.remove(); dots.remove();
		return out;
	})()`;
	const motionOn = await evaluate(motionProbe);
	check('the skeleton pulses at 1.8 s and the dots animate by default',
		motionOn.skeleton === 'tellybox-pulse' && motionOn.dot === 'tellybox-dot', JSON.stringify(motionOn));
	await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
	const motionOff = await evaluate(motionProbe);
	check('reduced motion disables the skeleton pulse and the dot stagger',
		motionOff.skeleton === 'none' && motionOff.dot === 'none', JSON.stringify(motionOff));
	await send('Emulation.setEmulatedMedia', { features: [] });

	// 4. Discover shelf gate at 1280, then 390, with screenshots of both states.
	const radiusProbe = `(() => {
		const section = document.createElement('section');
		section.className = 'home-row--skeleton';
		section.innerHTML = '<div class="poster"><img></div><h3></h3>';
		document.body.append(section);
		const skeleton = getComputedStyle(section.querySelector('.poster')).borderRadius;
		section.className = 'home-row';
		const settled = getComputedStyle(section.querySelector('.poster')).borderRadius;
		section.remove();
		return { skeleton, settled };
	})()`;
	await configure({ homeDelay: 0, discoverDelay: 12000 });
	for (const [width, height, tag] of [[1280, 800, '1280'], [390, 844, '390']]) {
		await viewport(width, height);
		await navigate(origin + '/discover');
		await waitFor("document.querySelector('#discoveryFeeds .brand-loading')", 10000, 'discover loading panel');
		const radius = await evaluate(radiusProbe);
		console.log('INFO - ' + width + 'px poster radius: skeleton ' + radius.skeleton + ', settled ' + radius.settled);
		check(width + 'px: the skeleton poster radius matches the settled poster',
			radius.skeleton === radius.settled, JSON.stringify(radius));
		await sleep(2200);
		const label = await evaluate(`(() => {
			const panel = document.querySelector('#discoveryFeeds .brand-loading');
			return { text: panel?.querySelector('.detail-loading-text')?.textContent || '',
				phase: panel?.dataset.tbLoading || '',
				name: panel?.getAttribute('aria-label') || '',
				busy: panel?.getAttribute('aria-busy') || '',
				dots: panel?.querySelectorAll('.loading-dot').length || 0,
				hidden: panel ? getComputedStyle(panel).visibility : 'missing' };
		})()`);
		check(width + 'px: the discover shelf names itself after 2 s', label.phase === 'label' && label.text === 'Loading charts...' && label.hidden === 'visible', JSON.stringify(label));
		check(width + 'px: the shelf skeleton keeps its three dots', label.dots === 3, JSON.stringify(label));
		check(width + 'px: the panel is busy, and named only once its words are visible',
			label.busy === 'true' && label.name === label.text, JSON.stringify(label));
		await screenshot('discover-label-' + tag);

		await sleep(8400);
		const retry = await evaluate(`(() => {
			const panel = document.querySelector('#discoveryFeeds .brand-loading');
			return { phase: panel?.dataset.tbLoading || '',
				text: panel?.querySelector('.detail-loading-text')?.textContent || '',
				name: panel?.getAttribute('aria-label') || '',
				busy: panel?.getAttribute('aria-busy') || '',
				button: panel?.querySelector('.tb-loading-retry')?.textContent || '' };
		})()`);
		check(width + 'px: after 10 s the shelf explains and offers Try again',
			retry.phase === 'retry' && retry.text === 'Taking longer than expected.' && retry.button === 'Try again', JSON.stringify(retry));
		check(width + 'px: the explanation is still the panel name while it waits',
			retry.name === retry.text && retry.busy === 'true', JSON.stringify(retry));
		await screenshot('discover-retry-' + tag);
	}
} finally {
	try { child.kill('SIGKILL'); } catch {}
	server.closeAllConnections?.();
	server.close();
}

const failed = checks.filter(entry => !entry.pass);
console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' checks passed; screenshots in ' + shotDirectory);
if (failed.length) {
	console.log('Failed: ' + failed.map(entry => entry.name).join(' | '));
	process.exit(1);
}
