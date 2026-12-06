/* UX/reliability audit - viewer-facing recovery paths, driven in real Chrome.
 *
 * Serves the real public/ app with a mocked /api layer that can fail a request
 * the way an offline browser does (the socket is destroyed, so fetch rejects
 * with TypeError: Failed to fetch). No server secrets, providers or real
 * media are used.
 *
 * Scenarios:
 *  1. offline boot -> overlay Try again re-runs auth and paints Home; the
 *     online event recovers the same way without a reload;
 *  2. a transport failure never prints "TypeError"/"Failed to fetch";
 *  3. a series whose episodes fail keeps the rendered title and offers one
 *     Try again inside the dialog, and the retry refetches only the dialog;
 *  4. a /api/status transport blip keeps the painted Home rails and offers one
 *     retry, while connected:false still shows the setup card;
 *  5. the 24/7 failure offers a retry that recovers the grid;
 *  6. leaving 24/7 resets the search placeholder and aria-label;
 *  7. one resume vocabulary: "50 min left", never "Resume - 50 min" or
 *     "Resume at 50 min".
 *
 * If Chrome is unavailable the check prints SKIP and exits 0; it never claims
 * a pass without running the browser.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDirectory = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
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
	console.log('SKIP: Chrome or Chromium was not found. Set CHROME_PATH to run the web UX audit check.');
	process.exit(0);
}

const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const transportSentence = 'Couldn’t reach your Tellybox. Check your connection and try again.';

// ---------------------------------------------------------------------------
// Mock API state
// ---------------------------------------------------------------------------
const control = {
	auth: 'ok',           // ok | offline
	status: 'ok',         // ok | offline
	connected: true,
	home: 'ok',           // ok | offline
	episodes: 'ok',       // ok | offline
	channels: 'ok',       // ok | offline
	search: 'ok',         // ok | offline
	discover: 'ok',       // ok | offline
	coming: 'ok',         // ok | offline
	statusDelay: 150,     // let the feed paint before a status blip
};
const calls = { auth: 0, status: 0, home: 0, episodes: 0, channels: 0, items: 0 };

const checks = [];
function check(name, pass, detail = '') {
	checks.push({ name, pass });
	console.log((pass ? 'PASS' : 'FAIL') + ' - ' + name + (pass ? '' : ' :: ' + detail));
}
function json(response, value, status = 200) {
	response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	response.end(JSON.stringify(value));
}
function offline(request) {
	try { request.socket.destroy(); } catch {}
}

const homeItem = { Id: 'movie-1', Name: 'Mock Film', Type: 'Movie', ProductionYear: 2024, RunTimeTicks: 5400 * 1e7, Genres: ['Drama'], Overview: 'A mock film.', Artwork: '', UserData: {} };
const homeFeed = {
	rows: [
		{ id: 'continue', title: 'Continue watching', note: 'Right where you left off', items: [{ ...homeItem, Id: 'movie-9', Name: 'Resume Film' }] },
		{ id: 'for-you', title: 'Picked for you', items: [homeItem] },
	],
	featured: [],
	availability: { pending: 0, artwork: { pending: 0, remaining: 0 } },
};

const contentTypes = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
	'.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8',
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
	if (route === '/__control/calls') { json(response, calls); return; }
	if (route.startsWith('/api/')) {
		if (route === '/api/auth/status') {
			calls.auth += 1;
			if (control.auth === 'offline') { offline(request); return; }
			return json(response, { local: true, home: true, authenticated: true, person: true, email: 'viewer@example.test', localPlayback: {} });
		}
		if (route === '/api/capabilities') return json(response, { canShare: false, playbackDefaults: {} });
		if (route === '/api/maintenance') return json(response, { enabled: false });
		if (route === '/api/favourites/home' || route === '/api/favourites') return json(response, { own: { id: 'profile', items: [] }, home: { items: [] }, items: [] });
		if (route === '/api/web/home') {
			calls.home += 1;
			if (control.home === 'offline') { offline(request); return; }
			return json(response, homeFeed);
		}
		if (route === '/api/status') {
			calls.status += 1;
			const reply = () => {
				if (control.status === 'offline') { offline(request); return; }
				json(response, { connected: control.connected, features: { discover: true, comingSoon: true, live: true, recordings: false } });
			};
			if (control.status === 'offline' && control.statusDelay) setTimeout(reply, control.statusDelay);
			else reply();
			return;
		}
		if (route === '/api/libraries') return json(response, [{ Id: 'lib-movies', CollectionType: 'movies', Name: 'Movies' }]);
		if (route === '/api/dispatcharr/channels') {
			calls.channels += 1;
			if (control.channels === 'offline') { offline(request); return; }
			return json(response, { groups: ['Mock'], items: [{ Id: 'c1', Name: '24/7 Mock One', Group: 'Mock', ChannelNumber: '1', Type: 'TvChannel', Nonstop: true }] });
		}
		if (/^\/api\/web\/items\/[^/]+\/episodes$/.test(route)) {
			calls.episodes += 1;
			if (control.episodes === 'offline') { offline(request); return; }
			return json(response, { items: [], notice: 'No episodes are available for this series yet.' });
		}
		if (/^\/api\/web\/items\/[^/]+$/.test(route)) {
			calls.items += 1;
			const id = decodeURIComponent(route.split('/').pop());
			if (id === 'series-1') return json(response, { Id: id, Name: 'Mock Series', Type: 'Series', Overview: 'A mock series.', RunTimeTicks: 0, Genres: [] });
			if (id === 'movie-9') return json(response, { ...homeItem, Id: id, Name: 'Resume Film', Overview: 'A mock film with saved progress.' });
			return json(response, { ...homeItem, Id: id, Name: 'Mock Film' });
		}
		if (route === '/api/web/similar') return json(response, { items: [] });
		if (route === '/api/search') {
			if (control.search === 'offline') { offline(request); return; }
			return json(response, { items: [], total: 0, pages: 0, notice: 'No matching films. Try another name.' });
		}
		if (route === '/api/discover' || route.startsWith('/api/discover/')) {
			if (control.discover === 'offline') { offline(request); return; }
			return json(response, { items: [], page: 1, pages: 1, sections: [], groups: [{ id: 'highlights', name: 'Highlights', rows: [] }], providers: [] });
		}
		if (route === '/api/coming-soon') {
			if (control.coming === 'offline') { offline(request); return; }
			return json(response, { tv: [], movies: [], sport: [], unavailable: [] });
		}
		if (route === '/api/web/items' || route === '/api/items') return json(response, { items: [], total: 0, genres: [] });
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
// Chrome / CDP plumbing
// ---------------------------------------------------------------------------
const profile = mkdtempSync(join(tmpdir(), 'tellybox-ux-audit-'));
mkdirSync(profile, { recursive: true });
const child = spawn(chromePath, [
	'--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
	'--disable-extensions', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0',
	'--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore' });

async function targetFor(port) {
	for (let attempt = 0; attempt < 120; attempt += 1) {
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
	const send = (method, params = {}) => new Promise((open, error) => {
		const messageId = ++id;
		pending.set(messageId, { open, error });
		socket.send(JSON.stringify({ id: messageId, method, params }));
	});
	return { send };
}

const port = Number(/--remote-debugging-port=(\d+)/.exec(child.spawnargs.join(' '))?.[1] || 0);
const results = { ok: false, checks: [], error: null };
try {
	// --remote-debugging-port=0 means "pick one"; read it from DevToolsActivePort.
	const activePortFile = join(profile, 'DevToolsActivePort');
	let debugPort = port;
	for (let attempt = 0; attempt < 120 && !debugPort; attempt += 1) {
		try { debugPort = Number(readFileSync(activePortFile, 'utf8').split('\n')[0]); } catch {}
		if (!debugPort) await sleep(100);
	}
	const target = await targetFor(debugPort);
	const { send } = await connect(target);
	await send('Page.enable');
	await send('Runtime.enable');

	const evaluate = async (expression) => {
		const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
		if (result.exceptionDetails) {
			const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
			throw new Error(description.split('\n')[0]);
		}
		return result.result.value;
	};
	const waitFor = async (expression, timeout = 10000, label = expression) => {
		const deadline = Date.now() + timeout;
		let last = null;
		while (Date.now() < deadline) {
			try { last = await evaluate(expression); if (last) return last; } catch (error) { last = error.message; }
			await sleep(80);
		}
		throw new Error('Timed out waiting for ' + label + ' (last: ' + JSON.stringify(last) + ')');
	};
	const navigate = async url => {
		await send('Page.navigate', { url });
		await waitFor("document.readyState === 'complete'", 15000, 'page load');
	};
	const click = async selector => {
		const clicked = await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return false; node.click(); return true; })()`);
		if (!clicked) throw new Error('Could not click ' + selector);
	};
	const configure = async patch => {
		await fetch(origin + '/__control/set', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
	};
	const resetCalls = async () => {
		for (const key of Object.keys(calls)) calls[key] = 0;
	};

	// 1. Offline boot: the overlay retry must re-run auth, not call a dead loadHomeFeed.
	await configure({ auth: 'offline', status: 'ok', connected: true, home: 'ok', episodes: 'ok', channels: 'ok' });
	await resetCalls();
	await navigate(origin + '/');
	await waitFor("document.getElementById('bootRetry') && !document.getElementById('bootRetry').hidden", 12000, 'boot retry');
	const overlayText = await evaluate("document.querySelector('.boot-overlay-text').textContent");
	const authBeforeRetry = calls.auth;
	check('offline boot shows the friendly sentence, not a transport error name', overlayText === transportSentence, JSON.stringify(overlayText));
	check('offline boot never mentions TypeError or Failed to fetch', !/TypeError|Failed to fetch/i.test(await evaluate('document.body.textContent')), 'body copy');

	await configure({ auth: 'ok' });
	await evaluate("window.__noReload = 'kept'");
	await click('#bootRetry');
	await waitFor("document.getElementById('bootOverlay').hidden && document.querySelectorAll('#homeRows .home-row').length > 0", 15000, 'home after retry');
	check('boot Try again re-runs /api/auth/status', calls.auth > authBeforeRetry, JSON.stringify(calls));
	check('boot Try again paints Home without a page reload', (await evaluate('window.__noReload')) === 'kept', 'marker lost');
	check('boot retry error copy is gone', !/Couldn’t reach your Tellybox/.test(await evaluate("document.querySelector('.boot-overlay-text').textContent")), 'overlay text');

	// 1b. The online event recovers an offline start the same way.
	await configure({ auth: 'offline' });
	await navigate(origin + '/');
	await waitFor("document.getElementById('bootRetry') && !document.getElementById('bootRetry').hidden", 12000, 'boot retry (online)');
	const authBeforeOnline = calls.auth;
	await configure({ auth: 'ok' });
	await evaluate("window.dispatchEvent(new Event('online'))");
	await waitFor("document.getElementById('bootOverlay').hidden && document.querySelectorAll('#homeRows .home-row').length > 0", 15000, 'home after online');
	check('online re-runs auth when the boot never reached it', calls.auth > authBeforeOnline, JSON.stringify(calls));
	check('online recovers Home without a manual reload', (await evaluate("location.pathname === '/' && document.querySelectorAll('#homeRows .home-row').length > 0")), 'home rows');

	// 3. Details dialog: episodes fail, title stays, one retry, retry refetches the dialog.
	await configure({ episodes: 'offline' });
	await navigate(origin + '/');
	await waitFor("document.querySelectorAll('#homeRows .home-row').length > 0", 12000, 'home rows before details');
	const loadingShown = await evaluate("(() => { window.__details = window.showDetails('series-1'); return Boolean(document.querySelector('#detailsBody .brand-loading')); })()");
	check('details opens with the animated loading treatment', loadingShown === true, 'no .brand-loading');
	await evaluate('window.__details');
	await waitFor("document.querySelector('.detail-error-panel')", 8000, 'details error panel');
	const partial = await evaluate(`(() => ({
		title: document.querySelector('#detailsTitle')?.textContent || '',
		panels: document.querySelectorAll('.detail-error-panel').length,
		buttons: [...document.querySelectorAll('.detail-error-panel button')].map(node => node.textContent),
		episodeLists: document.querySelectorAll('#detailsBody .episode-list').length,
	}))()`);
	check('a failed episodes request keeps the rendered title', partial.title === 'Mock Series', JSON.stringify(partial));
	check('the dialog shows exactly one error panel', partial.panels === 1, JSON.stringify(partial));
	check('the dialog offers exactly one Try again', partial.buttons.length === 1 && partial.buttons[0] === 'Try again', JSON.stringify(partial));
	check('the stale "Finding episodes" placeholder is removed', partial.episodeLists === 0, JSON.stringify(partial));
	check('the partial failure never prints TypeError or Failed to fetch', !/TypeError|Failed to fetch/i.test(await evaluate("document.querySelector('#detailsBody').textContent")), 'dialog copy');
	const episodesBeforeRetry = calls.episodes;
	await configure({ episodes: 'ok' });
	await click('.detail-error-panel button');
	await waitFor("!document.querySelector('.detail-error-panel') && document.querySelector('#detailsBody .episode-list')", 10000, 'episodes after retry');
	check('details Try again refetches the dialog', calls.episodes > episodesBeforeRetry && calls.items > 1, JSON.stringify(calls));
	check('the title is still the same title after the retry', (await evaluate("document.querySelector('#detailsTitle').textContent")) === 'Mock Series', 'title');

	// 4. Status blip: keep the rails, offer one retry, never the setup card.
	await evaluate("document.querySelector('#closeDetails')?.click()");
	await configure({ status: 'offline', connected: true, statusDelay: 150 });
	await navigate(origin + '/');
	await waitFor("document.querySelector('#homeTransportNotice')", 12000, 'home transport notice');
	const blip = await evaluate(`(() => ({
		rows: document.querySelectorAll('#homeRows .home-row').length,
		setup: document.body.textContent.includes('Set up Tellybox'),
		buttons: [...document.querySelectorAll('#homeTransportNotice button')].map(node => node.textContent),
		copy: document.querySelector('#homeTransportNotice')?.textContent || '',
	}))()`);
	check('a status blip keeps the rendered Home rails', blip.rows > 1, JSON.stringify(blip));
	check('a status blip does not show the setup card', blip.setup === false, JSON.stringify(blip));
	check('a status blip offers one Try again', blip.buttons.length === 1 && blip.buttons[0] === 'Try again', JSON.stringify(blip));
	check('a status blip uses the friendly sentence', blip.copy.includes(transportSentence), JSON.stringify(blip));
	const statusBeforeRetry = calls.status;
	// A second blip must leave the same retry usable.
	await click('#homeTransportNotice button');
	await waitFor("(() => { const button = document.querySelector('#homeTransportNotice button'); return button && !button.disabled && button.textContent === 'Try again'; })()", 10000, 'retry re-armed after a second blip');
	check('a repeat blip leaves the retry usable', true);
	await configure({ status: 'ok' });
	await click('#homeTransportNotice button');
	await waitFor("!document.querySelector('#homeTransportNotice')", 10000, 'notice cleared');
	check('the blip retry re-runs the boot wiring', calls.status > statusBeforeRetry, JSON.stringify(calls));
	check('the blip retry keeps the rails on screen', (await evaluate("document.querySelectorAll('#homeRows .home-row').length")) > 1, 'rows after retry');

	// 4b. A genuine connected:false still shows the setup card. Home also has no
	// feed to paint in that state (the server is not set up yet).
	await configure({ status: 'ok', connected: false, home: 'offline' });
	// A genuinely fresh first run: no saved Home snapshot to repaint.
	await evaluate('localStorage.clear()');
	await navigate(origin + '/');
	await waitFor("[...document.querySelectorAll('#homeRows h2')].some(node => node.textContent === 'Set up Tellybox')", 12000, 'setup card');
	check('connected:false still shows the setup card', true);
	await configure({ home: 'ok' });

	// 6. 24/7 failure offers a retry, then the placeholder resets on a normal view.
	await configure({ connected: true, channels: 'offline' });
	await navigate(origin + '/?view=nonstop');
	await waitFor("document.getElementById('nonstopRetry')", 12000, '24/7 retry');
	const nonstopCopy = await evaluate("document.getElementById('status').textContent");
	check('24/7 failure shows the friendly sentence', nonstopCopy.includes(transportSentence), JSON.stringify(nonstopCopy));
	await configure({ channels: 'ok' });
	await click('#nonstopRetry');
	await waitFor("document.querySelector('.nonstop-card')", 10000, '24/7 grid after retry');
	check('24/7 Try again recovers the grid', true);
	check('24/7 sets its own search copy', (await evaluate("document.getElementById('search').placeholder")) === 'Find a 24/7 stream…', 'placeholder');
	await evaluate("window.selectLibrary('lib-movies')");
	await waitFor("document.getElementById('search').placeholder === 'Find a film, show or episode…'", 8000, 'placeholder reset');
	check('leaving 24/7 resets the placeholder', (await evaluate("document.getElementById('search').placeholder")) === 'Find a film, show or episode…', 'placeholder');
	check('leaving 24/7 resets the aria-label', (await evaluate("document.getElementById('search').getAttribute('aria-label')")) === 'Search the collection', 'aria-label');

	// 7. One resume vocabulary across details, cards and the Continue helper.
	await navigate(origin + '/');
	await waitFor("document.querySelectorAll('#homeRows .home-row').length > 0", 12000, 'home rows for resume');
	await evaluate("localStorage.setItem('jimbo-progress-movie-9', '2400')");
	await evaluate("window.showDetails('movie-9')");
	await waitFor("document.querySelector('#detailsTitle')?.textContent === 'Resume Film'", 8000, 'resume details');
	const resumeLabels = await evaluate(`(() => {
		const play = [...document.querySelectorAll('#detailsBody button.button.primary')].map(node => node.textContent).join(' ');
		const badge = window.card({ Id: 'movie-9', Name: 'Resume Film', Type: 'Movie', RunTimeTicks: 5400 * 1e7 }, false, { play: true }).querySelector('.resume-badge')?.textContent || '';
		return { play, badge, continue: window.continueStatus(2400, 5400, false) };
	})()`);
	check('details says "Resume · 50 min left"', resumeLabels.play.includes('Resume · 50 min left'), JSON.stringify(resumeLabels));
	check('the card badge says "50 min left"', resumeLabels.badge === '50 min left', JSON.stringify(resumeLabels));
	check('the Continue row says "50 min left"', resumeLabels.continue === '50 min left', JSON.stringify(resumeLabels));
	check('no "Resume -" or "Resume at" wording remains', !/Resume\s*-\s*\d|Resume at \d/.test(resumeLabels.play + ' ' + resumeLabels.badge), JSON.stringify(resumeLabels));

	// 4/5. One error surface per screen area, and no stranded loading text.
	await configure({ search: 'offline' });
	await navigate(origin + '/search?q=mock');
	await waitFor("document.querySelector('#searchError') && !document.querySelector('#searchError').hidden", 12000, 'search page error');
	const searchState = await evaluate(`(() => ({
		message: document.querySelector('#searchError').textContent,
		retries: [...document.querySelectorAll('#searchError button')].filter(button => button.textContent === 'Try again').length,
		sectionRetries: [...document.querySelectorAll('#availableSection button, #moreSection button, #channelsSection button')].filter(button => button.textContent === 'Try again').length,
	}))()`);
	check('Search shows one page-level error', searchState.retries === 1, JSON.stringify(searchState));
	check('Search adds no per-section Try again', searchState.sectionRetries === 0, JSON.stringify(searchState));
	check('Search uses the friendly sentence', searchState.message.includes(transportSentence), JSON.stringify(searchState));
	await configure({ search: 'ok' });
	await click('#searchError button');
	await waitFor("document.querySelector('#searchError').hidden", 10000, 'search retry clears the error');
	check('Search Try again reloads the area once', true);

	await configure({ discover: 'offline' });
	await navigate(origin + '/discover');
	await waitFor("document.querySelector('#discoverRetry') && !document.querySelector('#discoverRetry').hidden", 15000, 'discover retry');
	const discoverState = await evaluate(`(() => ({
		message: document.querySelector('#discoverStatus').textContent,
		retries: document.querySelectorAll('#discoverRetry').length,
		shelfRetries: [...document.querySelectorAll('#discoveryFeeds button')].filter(button => button.textContent === 'Try again').length,
		loaders: document.querySelectorAll('#discoveryFeeds .brand-loading').length,
	}))()`);
	check('Discover shows one page-level retry', discoverState.retries === 1, JSON.stringify(discoverState));
	check('Discover adds no per-shelf retry buttons', discoverState.shelfRetries === 0, JSON.stringify(discoverState));
	check('Discover leaves no stranded loading panels', discoverState.loaders === 0, JSON.stringify(discoverState));
	check('Discover uses the friendly sentence', discoverState.message.includes(transportSentence), JSON.stringify(discoverState));

	await configure({ coming: 'offline' });
	await navigate(origin + '/coming-soon');
	await waitFor("document.querySelector('#comingRetry') && !document.querySelector('#comingRetry').hidden", 15000, 'coming retry');
	const comingState = await evaluate(`(() => ({
		status: document.querySelector('#comingStatus').textContent,
		visible: !document.querySelector('#comingStatus').hidden,
		summary: document.querySelector('#calendarSummary').textContent,
		retries: [...document.querySelectorAll('#comingRetry')].filter(node => !node.hidden).length,
		loader: document.querySelectorAll('#comingLoading').length,
	}))()`);
	check('Coming soon prints the failure once', comingState.visible && comingState.status.includes(transportSentence) && comingState.summary === '', JSON.stringify(comingState));
	check('Coming soon offers one retry', comingState.retries === 1, JSON.stringify(comingState));
	check('Coming soon stops the loader on failure', comingState.loader === 0, JSON.stringify(comingState));
	await configure({ coming: 'ok' });
	await click('#comingRetry');
	await waitFor("document.querySelector('#comingRetry').hidden && !document.querySelector('#comingLoading')", 15000, 'coming retry settles');
	check('Coming soon Try again clears the error', !(await evaluate("document.querySelector('#comingStatus').textContent")).includes('Couldn’t reach'), 'status copy');

	results.checks = checks;
	results.ok = checks.every(entry => entry.pass);
} catch (error) {
	results.error = error.message;
	results.checks = checks;
	console.error('ERROR: ' + error.message);
} finally {
	child.kill();
	await sleep(500);
	try { rmSync(profile, { recursive: true, force: true }); } catch {}
	server.closeAllConnections();
	server.close();
}
const failed = checks.filter(entry => !entry.pass);
console.log('\n' + (results.ok ? 'ALL CHECKS PASSED' : 'FAILURES: ' + failed.length + '/' + checks.length));
if (!results.ok) {
	console.log(JSON.stringify({ failed, error: results.error }, null, 2));
	process.exitCode = 1;
}
