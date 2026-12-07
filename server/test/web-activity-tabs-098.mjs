/* Browser regression for release 098 Activity/Logs tabs.
 * Serves the real public files and a deterministic activity snapshot with
 * mixed/unknown browser sign-in dates. Verifies desktop and mobile tab
 * visibility, default Activity preview, Logs filters/history, keyboard tab
 * switching, and that the correctly sorted browser row is the one revoked. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActivity } from '../activity.mjs';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const outDir = fileURLToPath(new URL('../../outputs/Tellybox-browser-signout-098/evidence/', import.meta.url));
mkdirSync(outDir, { recursive: true });
const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
	'/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean).find(candidate => existsSync(candidate));
if (!chromePath) { console.log('SKIP: Chrome or Chromium was not found. Set CHROME_PATH.'); process.exit(0); }

const now = Date.now();
const rawRecent = Array.from({ length: 12 }, (_, index) => ({
	id: 'event-' + index, type: index === 2 ? 'login_success' : 'playback', time: now - index * 60000,
	title: 'Event ' + (index + 1), state: index === 2 ? '' : 'ended', position: 60 + index,
	personName: index % 3 === 0 ? 'Alice' : '', local: index % 2 === 0,
	browser: 'Mozilla/5.0 (Windows NT 10.0)', ip: '192.0.2.' + (index + 1)
}));
// A legacy response has no sessionId anywhere and still contains the
// watch_started heartbeat that must never become a second connection row.
rawRecent.push({ id: 'started-1', type: 'watch_started', time: now - 300000, title: 'Event 1',
	state: 'requested', personName: 'Alice', local: true, home: true,
	browser: 'Mozilla/5.0 (Windows NT 10.0)', ip: '192.0.2.1' });
const legacyActive = [{ title: 'Event 1', state: 'playing', position: 120, duration: 600, updated: now - 5000,
	firstSeen: now - 300000, personName: 'Alice', local: true, home: true,
	browser: 'Mozilla/5.0 (Windows NT 10.0)', ip: '192.0.2.1' }];

// A grouped response: one row per connection with sessionId + startedAt.
// s-a and s-b share identity/device/title and are one minute apart, so the
// client fallback would merge them; two sessionIds must stay two rows.
const liveRow = { id: 'g-live', sessionId: 's-live', type: 'playback', title: 'Live show',
	state: 'playing', position: 120, duration: 600, time: now - 300000, updated: now - 5000,
	startedAt: now - 3600000, personName: 'Alice', local: true, home: true,
	browser: 'Mozilla/5.0 (Windows NT 10.0)', ip: '192.0.2.1' };
const groupedRow = (id, sessionId, title, time, startedAt, overrides = {}) => ({ id, sessionId, type: 'playback',
	title, state: 'ended', position: 60, duration: 600, time, updated: time, startedAt,
	personName: 'Alice', local: true, home: true, browser: 'Mozilla/5.0 (Windows NT 10.0)', ip: '192.0.2.2', ...overrides });
const groupedRecent = [
	liveRow,
	groupedRow('g-a', 's-a', 'Event 1', now - 60000, now - 3600000),
	groupedRow('g-b', 's-b', 'Event 1', now - 120000, now - 4000000),
	groupedRow('g-c', 's-c', 'Event 4', now - 180000, now - 7200000, { personName: '', local: false, browser: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }),
	groupedRow('g-d', 's-d', 'Event 5', now - 240000, now - 10800000),
	groupedRow('g-e', 's-e', 'Event 6', now - 300000, now - 14400000)
];
const groupedActive = [{ ...liveRow }];
const groupedSessionStart = new Date(now - 3600000).toISOString();

let browsers = [
	{ id: 'b-old', personName: 'Old browser', browser: 'Mozilla/5.0 (Windows NT 10.0)', created: now - 3 * 3600000, localBrowser: false },
	{ id: 'b-unknown', personName: 'Unknown date', browser: 'Mozilla/5.0 (Windows NT 10.0)', localBrowser: false },
	{ id: 'b-tie1', personName: 'Tie one', browser: 'Mozilla/5.0 (Windows NT 10.0)', created: now - 2 * 3600000, localBrowser: false },
	{ id: 'b-new', personName: 'Newest browser', browser: 'Mozilla/5.0 (Windows NT 10.0)', created: now - 3600000, localBrowser: false },
	{ id: 'b-tie2', personName: 'Tie two', browser: 'Mozilla/5.0 (Windows NT 10.0)', created: now - 2 * 3600000, localBrowser: false }
];
const revoked = [];
let legacyMode = false;
const baseSnapshot = (active, recent) => ({
	active, downloads: [], recent,
	browsers,
	stats: { active: 1, plays: 3, remoteIps: 1, failed: 1 }, bandwidth: null,
	viewing: { since: now, users: [] },
	page: { limit: 50, offset: 0, total: recent.length, hasMore: false, retentionDays: 30 },
	facets: { users: [{ id: 'person:alice', name: 'Alice' }], devices: [{ id: 'browser:b-new', name: 'Desktop web' }] },
	historySince: now - 86400000, lastLogins: {}
});
const rawSnapshot = () => baseSnapshot(legacyActive, rawRecent);
const groupedSnapshot = () => baseSnapshot(groupedActive, groupedRecent);

// Real pre-deploy history: records written before sessionId existed, folded by
// the current server's group=sessions mode. This is the deploy-gate capture.
const predeployDirectory = mkdtempSync(join(tmpdir(), 'tellybox-predeploy-131-'));
const predeployNow = Date.now();
const predeployStart = predeployNow - 3 * 3600000;
const predeployEnd = predeployNow - 2 * 3600000;
const predeployIdentity = { personName: 'Alice', local: true, home: true,
	browser: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' };
writeFileSync(join(predeployDirectory, 'activity.json'), JSON.stringify([
	{ id: 'pre-watch', type: 'watch_started', title: 'Pre-deploy film', state: 'requested',
		time: predeployStart, updated: predeployStart, ...predeployIdentity },
	{ id: 'pre-end', type: 'playback', title: 'Pre-deploy film', state: 'ended', position: 1200,
		duration: 3600, time: predeployStart + 60000, updated: predeployEnd, ...predeployIdentity },
	{ id: 'pre-other', type: 'playback', title: 'Other old film', state: 'ended', position: 600,
		duration: 3000, time: predeployNow - 5 * 3600000, updated: predeployNow - 4 * 3600000,
		personName: 'Bob', local: false, browser: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }
]));
const predeployActivity = createActivity(predeployDirectory);
const predeployGrouped = predeployActivity.snapshot({ group: 'sessions' });
const predeployPlain = predeployActivity.snapshot();
rmSync(predeployDirectory, { recursive: true, force: true });
let predeployMode = false;
const predeployResponse = grouped => ({
	...(grouped ? predeployGrouped : predeployPlain),
	browsers, viewing: { since: predeployNow, users: [] }, lastLogins: {},
	facets: { users: [], devices: [] }
});
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = createServer(async (request, response) => {
	const url = new URL(request.url, 'http://127.0.0.1');
	if (url.pathname === '/__legacy') {
		legacyMode = url.searchParams.get('on') === '1';
		response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{"ok":true}'); return;
	}
	if (url.pathname === '/__predeploy') {
		predeployMode = url.searchParams.get('on') === '1';
		response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{"ok":true}'); return;
	}
	if (url.pathname === '/api/activity') {
		if (predeployMode) {
			response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
			response.end(JSON.stringify(predeployResponse(url.searchParams.get('group') === 'sessions')));
			return;
		}
		// group=sessions returns folded rows; an older server (legacyMode)
		// ignores the parameter and returns the raw feed instead.
		const grouped = !legacyMode && url.searchParams.get('group') === 'sessions';
		response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		response.end(JSON.stringify(grouped ? groupedSnapshot() : rawSnapshot()));
		return;
	}
	if (url.pathname === '/api/auth/revoke-browser') {
		let body = '';
		for await (const chunk of request) body += chunk;
		const id = JSON.parse(body || '{}').id;
		revoked.push(id);
		browsers = browsers.filter(browser => browser.id !== id);
		response.writeHead(200, { 'Content-Type': 'application/json' });
		response.end('{"ok":true}');
		return;
	}
	if (url.pathname.startsWith('/api/')) {
		response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{}'); return;
	}
	if (url.pathname === '/settings') {
		response.writeHead(200, { 'Content-Type': types['.html'] });
		response.end(readFileSync(join(publicDirectory, 'settings.html'))); return;
	}
	if (url.pathname === '/') {
		response.writeHead(200, { 'Content-Type': types['.html'] });
		response.end(readFileSync(join(publicDirectory, 'activity.html'))); return;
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

const profile = mkdtempSync(join(tmpdir(), 'tellybox-activity-tabs-098-'));
const child = spawn(chromePath, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
	'--no-default-browser-check', '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
	...(process.env.CHROME_FLAGS ? process.env.CHROME_FLAGS.split(' ').filter(Boolean) : []), 'about:blank'],
	{ stdio: 'ignore' });
const results = [];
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

	for (const viewport of [{ name: 'desktop', width: 1180, height: 900, mobile: false }, { name: 'mobile', width: 390, height: 844, mobile: true }]) {
		await send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
		await send('Page.navigate', { url: origin + '/' });
		await waitFor("document.querySelectorAll('#stats .act-stat').length === 5 && document.querySelectorAll('#connections .session-row').length === 6 && document.querySelectorAll('#history .activity-entry').length === 13 && document.querySelectorAll('#browsers button').length === 5", 'activity tabs');
		await sleep(150);
		const layout = await evaluate(`(() => {
			const tablist = document.querySelector('.activity-tabs');
			const tabs = [...document.querySelectorAll('.activity-tab')];
			const rows = [...document.querySelectorAll('#connections .session-row')];
			const liveGroups = document.querySelectorAll('#connections .live-group');
			const history = document.querySelectorAll('#history .activity-entry');
			const browserRows = [...document.querySelectorAll('#browsers tbody tr')];
			const stats = [...document.querySelectorAll('#stats .act-stat')];
			const byKey = key => rows.find(row => row.dataset.sessionKey === key);
			const sessionA = byKey('session:s-a');
			const sessionB = byKey('session:s-b');
			const historyText = document.querySelector('#history').textContent;
			const connectionText = document.querySelector('#connections').textContent;
			return {
				tablistRole: tablist.getAttribute('role'),
				tablistVisible: tablist.getBoundingClientRect().height > 0,
				tabs: tabs.map(tab => ({ text: tab.textContent, selected: tab.getAttribute('aria-selected'), visible: tab.getBoundingClientRect().height > 0 })),
				activityHidden: document.querySelector('#activityPanel').hidden,
				logsHidden: document.querySelector('#logsPanel').hidden,
				connectionCount: rows.length,
				liveGroups: liveGroups.length,
				liveCount: document.querySelectorAll('#connections .live-group .session-row').length,
				liveLabel: liveGroups[0] ? liveGroups[0].textContent : '',
				connectionHasDetails: Boolean(document.querySelector('#connections details')),
				connectionText,
				ariaPopup: rows.filter(row => row.getAttribute('aria-haspopup') === 'dialog').length,
				stateDots: document.querySelectorAll('#connections .session-dot').length,
				countPill: document.querySelector('#connectionsCount').textContent,
				countPillHidden: document.querySelector('#connectionsCount').hidden,
				statsLabels: stats.map(pill => pill.querySelector('.act-stat-label').textContent),
				statsLabelled: stats.filter(pill => pill.getAttribute('aria-label') && pill.title).length,
				historyCount: history.length,
				historyHasDetails: document.querySelectorAll('#history details').length,
				historyHasWatchStarted: /Started watching/.test(historyText),
				// Two sessionIds with the same identity/device/title one minute
				// apart: the fallback heuristic would merge them, so two rows
				// prove the grouped sessionId keys were used.
				distinctSessions: Boolean(sessionA && sessionB),
				sessionAStart: sessionA && sessionA.querySelector('time')
					? sessionA.querySelector('time').getAttribute('datetime') : '',
				browserIds: browserRows.map(row => row.getAttribute('data-browser-id')),
				browserText: browserRows.map(row => row.textContent),
				filterVisible: document.querySelector('#filter').getBoundingClientRect().width > 0,
				pageOverflow: document.documentElement.scrollWidth - window.innerWidth
			};
		})()`);
		await screenshot('activity-tabs-098-' + viewport.name + '.png');

		// Modal: a row opens the native dialog, Escape closes it and focus
		// returns to that row.
		await evaluate("document.querySelector('#connections .session-row').focus(); true");
		const modal = await evaluate(`(async () => {
			const row = document.querySelector('#connections .session-row');
			const key = row.dataset.sessionKey;
			row.click();
			await new Promise(resolve => setTimeout(resolve, 60));
			const dialog = document.querySelector('#sessionDialog');
			const labels = [...dialog.querySelectorAll('.activity-detail-list dt')];
			const valueAfter = text => {
				const dt = labels.find(node => node.textContent === text);
				return dt && dt.nextElementSibling ? dt.nextElementSibling.textContent : '';
			};
			return {
				key,
				open: dialog.open,
				isModal: dialog.matches(':modal'),
				title: document.querySelector('#sessionDialogTitle').textContent,
				headings: [...dialog.querySelectorAll('.session-dialog-section h3')].map(node => node.textContent),
				historyItems: dialog.querySelectorAll('.session-history li').length,
				historyTimes: [...dialog.querySelectorAll('.session-history .hist-time')].map(node => node.textContent),
				lastUpdate: valueAfter('Last update'),
				focusInside: dialog.contains(document.activeElement)
			};
		})()`);
		await screenshot('activity-modal-098-' + viewport.name + '.png');
		await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
		await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
		await sleep(150);
		const closed = await evaluate(`(() => ({
			open: document.querySelector('#sessionDialog').open,
			focused: document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.sessionKey || '' : ''
		}))()`);

		// Refresh stability: row focus survives the rebuild and an open modal
		// is re-rendered in place rather than closed.
		const stability = await evaluate(`(async () => {
			const rows = [...document.querySelectorAll('#connections .session-row')];
			rows[2].focus();
			const key = rows[2].dataset.sessionKey;
			await refresh();
			const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.sessionKey : '';
			document.querySelector('#connections .session-row').click();
			const dialog = document.querySelector('#sessionDialog');
			const title = document.querySelector('#sessionDialogTitle').textContent;
			await refresh();
			const after = {
				open: dialog.open,
				title: document.querySelector('#sessionDialogTitle').textContent,
				historyItems: dialog.querySelectorAll('.session-history li').length
			};
			dialog.close();
			return { key, focusKept: focused === key, title, after };
		})()`);

		await evaluate("document.querySelector('#tabLogs').click(); true");
		await sleep(150);
		const logs = await evaluate(`(() => ({
			selected: document.querySelector('#tabLogs').getAttribute('aria-selected'),
			activityHidden: document.querySelector('#activityPanel').hidden,
			logsHidden: document.querySelector('#logsPanel').hidden,
			filtersVisible: document.querySelector('#filter').getBoundingClientRect().width > 0,
			historyCount: document.querySelectorAll('#history .activity-entry').length,
			detailsClosed: ![...document.querySelectorAll('#history details')].some(details => details.open),
			tabVisible: document.querySelector('#tabLogs').getBoundingClientRect().height > 0,
			pageOverflow: document.documentElement.scrollWidth - window.innerWidth
		}))()`);
		await screenshot('activity-logs-098-' + viewport.name + '.png');

		// Keyboard: focus Activity and move right into Logs.
		await evaluate("document.querySelector('#tabActivity').focus(); true");
		const keyboard = await evaluate(`(() => {
			const tab = document.querySelector('#tabActivity');
			tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
			return { selected: document.querySelector('#tabLogs').getAttribute('aria-selected'), focused: document.activeElement === document.querySelector('#tabLogs') };
		})()`);

		// Refresh must keep the selected tab, filter and focus.
		await evaluate("document.querySelector('#filter').value = 'login'; document.querySelector('#filter').focus(); true");
		const refresh = await evaluate(`(async () => {
			if (typeof refresh === 'function') await refresh();
			return {
				selected: document.querySelector('#tabLogs').getAttribute('aria-selected'),
				filter: document.querySelector('#filter').value,
				logsHidden: document.querySelector('#logsPanel').hidden,
				focused: document.activeElement === document.querySelector('#filter')
			};
		})()`);
		results.push({ viewport, layout, modal, closed, stability, logs, keyboard, refresh });
	}

	// Legacy response: the server ignores group=sessions and returns the raw
	// feed. Connections must fall back to identity|device|title and still show
	// one row per session (watch_started folded), while Logs stays raw.
	await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 900, deviceScaleFactor: 1, mobile: false });
	await fetch(origin + '/__legacy?on=1');
	await send('Page.navigate', { url: origin + '/' });
	await waitFor("document.querySelectorAll('#connections .session-row').length === 11 && document.querySelectorAll('#history .activity-entry').length === 13", 'legacy fallback');
	await sleep(150);
	const legacy = await evaluate(`(() => {
		const rows = [...document.querySelectorAll('#connections .session-row')];
		return {
			connectionCount: rows.length,
			historyCount: document.querySelectorAll('#history .activity-entry').length,
			liveGroups: document.querySelectorAll('#connections .live-group').length,
			countPill: document.querySelector('#connectionsCount').textContent,
			connectionText: document.querySelector('#connections').textContent,
			historyText: document.querySelector('#history').textContent,
			eventOneRows: [...document.querySelectorAll('#connections .session-title')].filter(node => node.textContent === 'Event 1').length,
			keys: rows.map(row => row.dataset.sessionKey)
		};
	})()`);
	await screenshot('activity-tabs-098-legacy.png');
	await fetch(origin + '/__legacy?on=0');
	results.push({ legacy });

	// Real pre-deploy history through the current server's grouped mode: the
	// un-stamped watch_started + playback pair is one Ended row.
	await fetch(origin + '/__predeploy?on=1');
	await send('Page.navigate', { url: origin + '/' });
	await waitFor("document.querySelectorAll('#connections .session-row').length === 2 && document.querySelectorAll('#history .activity-entry').length === 3", 'pre-deploy history');
	await sleep(150);
	const predeploy = await evaluate(`(() => {
		const rows = [...document.querySelectorAll('#connections .session-row')];
		const titles = rows.map(row => row.querySelector('.session-title').textContent);
		const film = rows.find(row => row.querySelector('.session-title').textContent === 'Pre-deploy film');
		const start = node => node.querySelector('time').getAttribute('datetime');
		return {
			connectionCount: rows.length,
			historyCount: document.querySelectorAll('#history .activity-entry').length,
			titles,
			filmKey: film ? film.dataset.sessionKey : '',
			filmStart: film ? start(film) : '',
			endedRows: rows.filter(row => /Ended/.test(row.textContent)).length,
			liveGroups: document.querySelectorAll('#connections .live-group').length
		};
	})()`);
	await screenshot('activity-tabs-098-predeploy.png');
	const predeployDialog = await evaluate(`(async () => {
		const film = [...document.querySelectorAll('#connections .session-row')]
			.find(row => row.querySelector('.session-title').textContent === 'Pre-deploy film');
		film.click();
		await new Promise(resolve => setTimeout(resolve, 60));
		const dialog = document.querySelector('#sessionDialog');
		const labels = [...dialog.querySelectorAll('.activity-detail-list dt')];
		const valueAfter = text => {
			const dt = labels.find(node => node.textContent === text);
			return dt && dt.nextElementSibling ? dt.nextElementSibling.textContent : '';
		};
		return { open: dialog.open, started: valueAfter('Started'), ended: valueAfter('Ended'),
			historyTimes: [...dialog.querySelectorAll('.session-history .hist-time')].map(node => node.textContent) };
	})()`);
	await screenshot('activity-tabs-098-predeploy-dialog.png');
	await evaluate("document.querySelector('#sessionDialogDone').click(); true");
	await sleep(80);
	await fetch(origin + '/__predeploy?on=0');
	results.push({ predeploy, predeployDialog });

	// Click the middle row after newest-first sorting. It must revoke only that id.
	await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 900, deviceScaleFactor: 1, mobile: false });
	await send('Page.navigate', { url: origin + '/' });
	await waitFor("document.querySelectorAll('#browsers button').length === 5", 'sorted browsers');
	const before = await evaluate("[...document.querySelectorAll('#browsers tbody tr')].map(row => row.getAttribute('data-browser-id'))");
	await evaluate("document.querySelectorAll('#browsers button')[1].click(); true");
	await waitFor("document.querySelectorAll('#browsers button').length === 4", 'target browser removal');
	const after = await evaluate("[...document.querySelectorAll('#browsers tbody tr')].map(row => row.getAttribute('data-browser-id'))");
	results.push({ revoke: { before, after, revoked } });

	let ready = true;
	for (const row of results.filter(entry => entry.layout)) {
		if (row.layout.tablistRole !== 'tablist' || !row.layout.tablistVisible) ready = false;
		if (row.layout.tabs.length !== 4 || !row.layout.tabs.every(tab => tab.visible)) ready = false;
		if (row.layout.tabs[0].selected !== 'true' || row.layout.tabs[1].selected !== 'false') ready = false;
		if (row.layout.activityHidden || !row.layout.logsHidden) ready = false;
		// Grouped response: six sessions from six sessionIds, one live pinned,
		// while Logs keeps all thirteen raw records (including watch_started).
		if (row.layout.connectionCount !== 6 || row.layout.liveGroups !== 1 || row.layout.connectionHasDetails) ready = false;
		if (row.layout.liveCount !== 1) ready = false;
		if (!/Live now/.test(row.layout.liveLabel)) ready = false;
		if (row.layout.ariaPopup !== 6 || row.layout.stateDots !== 6) ready = false;
		if (row.layout.countPill !== '1 live' || row.layout.countPillHidden) ready = false;
		if (/Signed in|Sign-in failed|Started watching/.test(row.layout.connectionText)) ready = false;
		if (!row.layout.distinctSessions) ready = false;
		if (row.layout.sessionAStart !== groupedSessionStart) ready = false;
		if (row.layout.statsLabels.join('|') !== 'Watching now|Plays 24h|Remote IPs 24h|Failed logins 24h|Remote upload') ready = false;
		if (row.layout.statsLabelled !== 5) ready = false;
		if (row.layout.historyCount !== 13 || row.layout.historyHasDetails !== 13) ready = false;
		if (!row.layout.historyHasWatchStarted) ready = false;
		if (row.layout.pageOverflow > 1 || row.layout.filterVisible) ready = false;
		if (!row.modal.open || !row.modal.isModal || !row.modal.focusInside) ready = false;
		// Empty diagnostic sections are omitted, so this sparse session has no
		// Playback heading but keeps the other four sections.
		for (const heading of ['Viewer', 'Network', 'Position and times', 'Session history']) {
			if (!row.modal.headings.includes(heading)) ready = false;
		}
		if (row.modal.headings.includes('Playback')) ready = false;
		if (row.modal.historyItems < 1) ready = false;
		// The live dialog ends its history with a now item at the heartbeat.
		if (row.modal.historyTimes.length < 2) ready = false;
		const nowClock = (row.modal.lastUpdate.match(/\d{2}:\d{2}/) || [])[0];
		if (!nowClock || row.modal.historyTimes[row.modal.historyTimes.length - 1] !== nowClock) ready = false;
		if (!row.modal.title) ready = false;
		if (row.closed.open || row.closed.focused !== row.modal.key) ready = false;
		if (!row.stability.focusKept) ready = false;
		if (!row.stability.after.open || row.stability.after.title !== row.stability.title) ready = false;
		if (row.logs.selected !== 'true' || !row.logs.activityHidden || row.logs.logsHidden) ready = false;
		if (!row.logs.filtersVisible || row.logs.historyCount !== 13 || !row.logs.detailsClosed || !row.logs.tabVisible) ready = false;
		if (row.logs.pageOverflow > 1) ready = false;
		if (!row.keyboard.selected || !row.keyboard.focused) ready = false;
		if (row.refresh.selected !== 'true' || row.refresh.filter !== 'login' || row.refresh.logsHidden || !row.refresh.focused) ready = false;
	}
	const legacyRow = results.find(entry => entry.legacy)?.legacy;
	if (!legacyRow) ready = false;
	else {
		if (legacyRow.connectionCount !== 11 || legacyRow.historyCount !== 13) ready = false;
		if (legacyRow.liveGroups !== 1 || legacyRow.countPill !== '1 live') ready = false;
		if (legacyRow.eventOneRows !== 1) ready = false;
		if (/Started watching/.test(legacyRow.connectionText)) ready = false;
		if (!/Started watching/.test(legacyRow.historyText)) ready = false;
		if (!legacyRow.keys.every(key => !key.startsWith('session:'))) ready = false;
	}
	const predeployRow = results.find(entry => entry.predeploy)?.predeploy;
	const predeployDialogRow = results.find(entry => entry.predeployDialog)?.predeployDialog;
	if (!predeployRow || !predeployDialogRow) ready = false;
	else {
		if (predeployRow.connectionCount !== 2 || predeployRow.historyCount !== 3) ready = false;
		if (predeployRow.titles.filter(title => title === 'Pre-deploy film').length !== 1) ready = false;
		if (!predeployRow.filmKey.includes('legacy:')) ready = false;
		if (predeployRow.filmStart !== new Date(predeployStart).toISOString()) ready = false;
		if (predeployRow.endedRows !== 2 || predeployRow.liveGroups !== 0) ready = false;
		if (!predeployDialogRow.open || !predeployDialogRow.started || !predeployDialogRow.ended) ready = false;
		if (predeployDialogRow.started === predeployDialogRow.ended) ready = false;
		const predeployStartClock = (predeployDialogRow.started.match(/\d{2}:\d{2}/) || [])[0];
		const predeployEndClock = (predeployDialogRow.ended.match(/\d{2}:\d{2}/) || [])[0];
		const predeployHistory = predeployDialogRow.historyTimes || [];
		if (!predeployHistory.length || predeployHistory[0] !== predeployStartClock) ready = false;
		if (predeployHistory[predeployHistory.length - 1] !== predeployEndClock) ready = false;
	}
	const revoke = results.find(entry => entry.revoke)?.revoke;
	if (!revoke) ready = false;
	else {
		const expectedBefore = ['b-new', 'b-tie1', 'b-tie2', 'b-old', 'b-unknown'];
		if (JSON.stringify(revoke.before) !== JSON.stringify(expectedBefore)) ready = false;
		if (revoke.revoked[0] !== 'b-tie1') ready = false;
		if (JSON.stringify(revoke.after) !== JSON.stringify(['b-new', 'b-tie2', 'b-old', 'b-unknown'])) ready = false;
	}

	const report = { ready, results };
	writeFileSync(join(outDir, 'BROWSER-ACTIVITY-TABS-098.json'), JSON.stringify(report, null, 2) + '\n');
	console.log(JSON.stringify(report, null, 2));
	process.exitCode = ready ? 0 : 1;
} finally {
	child.kill();
	await sleep(800);
	try { rmSync(profile, { recursive: true, force: true }); } catch {}
	server.closeAllConnections();
	server.close();
}
