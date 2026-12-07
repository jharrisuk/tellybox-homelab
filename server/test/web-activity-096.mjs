/* Browser regression for Activity 096. Serves the real public files and a
 * deterministic /api/activity snapshot, then checks the desktop five-column
 * row, mobile wrapping, long names, unknown devices, expandable diagnostics
 * and the shared Settings overview. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const outDir = fileURLToPath(new URL('../../outputs/Tellybox-activity-096/evidence/', import.meta.url));
mkdirSync(outDir, { recursive: true });

const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
	'/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean).find(candidate => existsSync(candidate));
if (!chromePath) { console.log('SKIP: Chrome or Chromium was not found. Set CHROME_PATH.'); process.exit(0); }

const now = Date.now();
const longName = 'Alexandra Montgomery-Featherstonehaugh the Third';
const longTitle = 'The Extraordinarily Long Episode Title That Must Wrap Instead of Widening the Whole Page or Hiding the Badges';
const unknownAgents = ['', 'Roku/DVP-9.10 (519.10E04111A)', 'Some television box that does not identify itself'];
const devices = ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36',
	'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
	'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
	'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 SamsungBrowser/4.0',
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/119.0 Safari/537.36'];
const recent = Array.from({ length: 50 }, (_, index) => ({
	id: 'event-' + index,
	type: index % 9 === 0 ? 'login_success' : index % 7 === 0 ? 'login_failed' : 'playback',
	// A playback record's time is the session start; updated is the last
	// heartbeat/end. Keeping them an hour apart makes Started/Ended visible.
	time: now - index * 60000 - 3600000,
	updated: now - index * 60000,
	title: index % 4 === 0 ? longTitle : 'Episode ' + (index + 1),
	state: index % 9 === 0 || index % 7 === 0 ? '' : 'ended',
	position: 540 + index,
	personId: index % 3 === 0 ? 'a'.repeat(32) : '',
	personName: index % 3 === 0 ? longName : '',
	local: index % 2 === 0,
	home: index % 2 === 0,
	mediaRoute: index % 2 === 0 ? 'local' : index % 3 === 0 ? 'relay' : 'remote',
	ip: '192.0.2.' + (index + 1),
	browser: index % 5 === 0 ? unknownAgents[index % unknownAgents.length] : devices[index % devices.length],
	reason: index % 7 === 0 && index % 9 !== 0 ? 'Incorrect password' : '',
	email: index % 9 === 0 ? 'alex@example.test' : index % 7 === 0 ? 'person@example.test' : ''
}));
const users = [
	{ id: 'person:' + 'a'.repeat(32), name: longName, seconds: 5400, minutes: 90, dailySeconds: 1800, dailyMinutes: 30, dailyLimitSeconds: 7200, dailyTimezone: 'Europe/London', dailyDay: '2026-11-08', lastLogin: now - 3600000 },
	{ id: 'local', name: 'Local', seconds: 600, minutes: 10, dailySeconds: null, dailyMinutes: null, dailyLimitSeconds: null, dailyTimezone: null, dailyDay: null, lastLogin: null }
];
const snapshot = {
	active: [
		{ id: 's1', title: longTitle, state: 'playing', position: 1800, duration: 3600, updated: now - 8000,
			personName: longName, personId: 'a'.repeat(32), local: true, home: true, mediaRoute: 'local',
			browser: devices[0], ip: '192.168.0.20', method: 'DirectPlay', remoteMbps: 0 },
		{ id: 's2', title: 'Remote television', state: 'buffering', position: 120, duration: 2400, updated: now - 4000,
			local: false, mediaRoute: 'relay', browser: devices[3], ip: '198.51.100.7', mediaIp: '203.0.113.9', method: 'Relay', remoteMbps: 4.2 },
		{ id: 's3', title: 'Unknown device stream', state: 'paused', position: 60, duration: 0, updated: now - 20000,
			local: false, mediaRoute: 'remote', browser: '', ip: '198.51.100.8' }
	],
	downloads: [{ title: 'Downloading episode', state: 'downloading', purpose: 'download',
		personName: longName, local: true, home: true, mediaRoute: 'local', browser: devices[0],
		bytes: 734003200, totalBytes: 1468006400, updated: now - 18000 }],
	recent,
	browsers: [
		{ id: 'b1', ip: '198.51.100.4', browser: devices[1], created: now - 86400000, expires: now + 86400000, personName: '' },
		{ id: 'b2', ip: '192.168.0.9', browser: devices[3], created: now - 172800000, lastSeen: now - 120000, localBrowser: true, personName: longName }
	],
	stats: { active: 3, plays: 27, remoteIps: 4, failed: 2 },
	bandwidth: { measuredMbps: 6.4, mbps: 50, activeTransfers: 2 },
	viewing: { since: now - 86400000 * 12, users },
	page: { limit: 50, offset: 0, total: 137, hasMore: true, windowDays: 30, retentionDays: 30 },
	facets: {
		users: [{ id: 'person:' + 'a'.repeat(32), name: longName }, { id: 'local', name: 'Local access' }],
		devices: [{ id: 'browser:b1', name: 'iPhone' }, { id: 'browser:b2', name: 'TV' }]
	},
	historySince: now - 86400000 * 30,
	lastLogins: {}
};

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
let readOnlyMode = false;
const server = createServer((request, response) => {
	const url = new URL(request.url, 'http://127.0.0.1');
	if (url.pathname === '/__readonly') {
		readOnlyMode = url.searchParams.get('on') === '1';
		response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{"ok":true}'); return;
	}
	if (url.pathname === '/api/activity') {
		if (readOnlyMode) {
			response.writeHead(403, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ error: 'Administrator access required.' }));
			return;
		}
		response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		response.end(JSON.stringify({ ...snapshot, page: { ...snapshot.page, offset: Number(url.searchParams.get('offset')) || 0, limit: Number(url.searchParams.get('limit')) || 50 } }));
		return;
	}
	if (url.pathname === '/api/activity/summary') {
		// The Settings Watching panel consumes the sanitized summary; the same
		// five values must match the Activity pills. In read-only mode the
		// summary carries two coarse live rows and no identifiers.
		response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		const active = readOnlyMode ? [
			{ title: 'Read-only live film', state: 'playing', purpose: 'watch', position: 600, duration: 3600,
				updated: now - 8000, local: true, home: true, personName: 'Local access', viewerKind: 'local', deviceLabel: 'Android TV' },
			{ title: 'Read-only remote film', state: 'buffering', purpose: 'watch', position: 120, duration: 2400,
				updated: now - 4000, local: false, home: false, personName: 'Unknown viewer', viewerKind: 'unknown',
				deviceLabel: 'Unknown device', mediaRoute: 'relay' }
		] : snapshot.active;
		response.end(JSON.stringify({ readOnly: true, generatedAt: now, downloadCount: 0,
			stats: { active: readOnlyMode ? 2 : 3, downloads: 0, plays: 27, failed: 2, remoteIps: 4 },
			bandwidth: { measuredMbps: 6.4, mbps: 50, activeTransfers: 2 },
			active }));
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

const profile = mkdtempSync(join(tmpdir(), 'tellybox-activity-096-'));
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
		await waitFor("document.querySelectorAll('#stats .act-stat').length === 5 && document.querySelectorAll('#connections .session-row').length > 0 && document.querySelectorAll('#history .activity-entry').length > 0", 'activity page');
		await sleep(250);
		const layout = await evaluate(`(() => {
			const rect = node => { const r = node.getBoundingClientRect(); return { top: Math.round(r.top), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) }; };
			const stats = [...document.querySelectorAll('#stats .act-stat')];
			const rows = [...document.querySelectorAll('#connections .session-row')];
			const titles = [...document.querySelectorAll('#connections .session-title')];
			const history = [...document.querySelectorAll('#history .activity-entry')];
			return {
				statCount: stats.length,
				statRects: stats.map(rect),
				statLabels: stats.map(node => node.querySelector('.act-stat-label').textContent),
				statValues: stats.map(node => node.querySelector('.act-stat-value').textContent),
				statLabelled: stats.filter(node => node.getAttribute('aria-label') && node.title).length,
				statsText: stats.map(node => node.textContent),
				connectionCount: rows.length,
				liveGroups: document.querySelectorAll('#connections .live-group').length,
				liveCount: document.querySelectorAll('#connections .live-group .session-row').length,
				rowOverflow: Math.max(0, ...rows.map(node => node.scrollWidth - node.clientWidth)),
				titleWrapped: titles.some(title => title.getBoundingClientRect().height > 24),
				stateDots: document.querySelectorAll('#connections .session-dot').length,
				downloadingHidden: document.querySelector('#downloadingSection').hidden,
				downloadRows: document.querySelectorAll('#downloading .session-row').length,
				downloadTable: Boolean(document.querySelector('#downloading table')),
				downloadText: document.querySelector('#downloading').textContent,
				historyCount: history.length,
				historyHasDetails: document.querySelectorAll('#history details').length,
				detailsOpen: [...document.querySelectorAll('#history details')].some(details => details.open),
				connectionsText: document.querySelector('#connections').textContent,
				ariaLabels: document.querySelectorAll('#connections [aria-label], #history [aria-label]').length,
				icons: document.querySelectorAll('#connections .device-icon').length,
				unknownIcons: document.querySelectorAll('#connections .device-icon.is-unknown').length,
				browserHeaders: [...document.querySelectorAll('#browsers thead th')].map(node => node.textContent),
				totalsHeaders: [...document.querySelectorAll('#viewingTotals thead th')].map(node => node.textContent),
				pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
				bodyOverflow: document.body.scrollWidth - window.innerWidth,
				totalsText: document.querySelector('#viewingTotals')?.textContent || '',
				browsersText: document.querySelector('#browsers')?.textContent || '',
				filters: ['#filter', '#userFilter', '#deviceFilter', '#dateFilter', '#ipFilter'].every(selector => Boolean(document.querySelector(selector))),
				paging: document.querySelector('#historyNext')?.disabled === false
			};
		})()`);
		// Capture the overview from the top.
		await evaluate('window.scrollTo(0, 0); true');
		await sleep(120);
		await screenshot('activity-' + viewport.name + '.png');
		if (viewport.name === 'desktop') {
			await evaluate("document.querySelector('#downloadingHeading').scrollIntoView({ block: 'start' }); true");
			await sleep(120);
			await screenshot('activity-downloading-desktop.png');
			await evaluate("document.querySelector('#totalsHeading').scrollIntoView({ block: 'start' }); true");
			await sleep(120);
			await screenshot('activity-desktop-totals.png');
			await evaluate("document.querySelector('#browsersHeading').scrollIntoView({ block: 'start' }); true");
			await sleep(120);
			await screenshot('activity-desktop-browsers.png');
		}
		// One row opens the session dialog; its five sections carry the
		// diagnostics that used to live in per-card <details> blocks.
		await evaluate("window.scrollTo(0, 0); document.querySelector('#connections .session-row').focus(); true");
		const modal = await evaluate(`(async () => {
			const row = document.querySelector('#connections .session-row');
			const key = row.dataset.sessionKey;
			row.click();
			await new Promise(resolve => setTimeout(resolve, 80));
			const dialog = document.querySelector('#sessionDialog');
			return {
				key,
				open: dialog.open,
				isModal: dialog.matches(':modal'),
				title: document.querySelector('#sessionDialogTitle').textContent,
				headings: [...dialog.querySelectorAll('.session-dialog-section h3')].map(node => node.textContent),
				historyItems: dialog.querySelectorAll('.session-history li').length,
				overflow: dialog.scrollWidth - dialog.clientWidth,
				focusInside: dialog.contains(document.activeElement)
			};
		})()`);
		await screenshot('activity-modal-' + viewport.name + '.png');
		// A refresh while the dialog is scrolled must keep the reader's place.
		modal.scroll = await evaluate(`(async () => {
			const dialog = document.querySelector('#sessionDialog');
			const body = dialog.querySelector('.session-dialog-body');
			const scroller = body && body.scrollHeight > body.clientHeight + 40 ? body : dialog;
			const scrollable = scroller.scrollHeight - scroller.clientHeight > 40;
			if (scrollable) scroller.scrollTop = 40;
			const before = scroller.scrollTop;
			await refresh();
			return { scrollable, before, after: scroller.scrollTop, open: dialog.open };
		})()`);
		await evaluate("document.querySelector('#sessionDialogDone').click(); true");
		await sleep(120);
		modal.closed = await evaluate("!document.querySelector('#sessionDialog').open");
		modal.focusReturned = await evaluate("document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.sessionKey || '' : ''");
		if (viewport.name === 'desktop') {
			// An ended session's dialog: Started is the session start, Ended is
			// the last heartbeat, and they must differ.
			await evaluate("window.scrollTo(0, 0); true");
			modal.ended = await evaluate(`(async () => {
				const row = [...document.querySelectorAll('#connections .session-row')].find(node => /Ended/.test(node.textContent));
				if (!row) return { found: false };
				row.click();
				await new Promise(resolve => setTimeout(resolve, 60));
				const dialog = document.querySelector('#sessionDialog');
				const labels = [...dialog.querySelectorAll('.activity-detail-list dt')];
				const valueAfter = text => {
					const dt = labels.find(node => node.textContent === text);
					return dt && dt.nextElementSibling ? dt.nextElementSibling.textContent : '';
				};
				return { found: true, open: dialog.open, title: document.querySelector('#sessionDialogTitle').textContent,
					started: valueAfter('Started'), ended: valueAfter('Ended'),
					historyTimes: [...dialog.querySelectorAll('.session-history .hist-time')].map(node => node.textContent) };
			})()`);
			await screenshot('activity-modal-ended-desktop.png');
			await evaluate("document.querySelector('#sessionDialogDone').click(); true");
			await sleep(100);
		}
		// Logs still has the searchable raw feed with collapsible diagnostics.
		await evaluate("document.querySelector('#tabLogs').click(); true");
		await sleep(150);
		await evaluate(`(() => { const summary = document.querySelector('#history details summary'); if (summary) { summary.click(); summary.focus(); } return true; })()`);
		await sleep(120);
		layout.expanded = await evaluate("Boolean(document.querySelector('#history details[open]'))");
		layout.expandedHeight = await evaluate("document.querySelector('#history details[open]')?.getBoundingClientRect().height || 0");
		await evaluate("document.querySelector('#history details[open]')?.scrollIntoView({ block: 'center' }); true");
		await sleep(120);
		await screenshot('activity-' + viewport.name + '-details.png');
		results.push({ viewport, layout, modal });
	}

	// Read-only Activity: the full log is refused and only the sanitized
	// summary (live rows + the explanatory line) is shown.
	await fetch(origin + '/__readonly?on=1');
	await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 900, deviceScaleFactor: 1, mobile: false });
	await send('Page.navigate', { url: origin + '/' });
	await waitFor("document.querySelector('#activityMessage').textContent.includes('Read-only statistics') && document.querySelectorAll('#connections .session-row').length === 2", 'read-only activity');
	await sleep(200);
	const readOnly = await evaluate(`(() => ({
		connectionCount: document.querySelectorAll('#connections .session-row').length,
		liveCount: document.querySelectorAll('#connections .live-group .session-row').length,
		countPill: document.querySelector('#connectionsCount').textContent,
		readOnlyLine: /Ended sessions need the full activity feed/.test(document.querySelector('#connections').textContent),
		message: document.querySelector('#activityMessage').textContent,
		tabLogsHidden: document.querySelector('#tabLogs').hidden,
		browsersHidden: document.querySelector('#browsers').hidden,
		totalsHidden: document.querySelector('#viewingTotals').hidden,
		downloadingHidden: document.querySelector('#downloadingSection').hidden,
		text: document.querySelector('#connections').textContent,
		pageOverflow: document.documentElement.scrollWidth - window.innerWidth
	}))()`);
	await screenshot('activity-readonly-desktop.png');
	await fetch(origin + '/__readonly?on=0');
	results.push({ readOnly });

	// Settings Watching overview must render the same five metric values.
	await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 900, deviceScaleFactor: 1, mobile: false });
	await send('Page.navigate', { url: origin + '/settings#activity' });
	await waitFor("(() => { const panel = document.querySelector('[data-settings=\"watching\"]'); return Boolean(panel && !panel.hidden && document.querySelectorAll('#settingsActivityStats .activity-stat').length === 5); })()", 'settings overview');
	await sleep(300);
	const settings = await evaluate(`(() => {
		const rect = node => { const r = node.getBoundingClientRect(); return { top: Math.round(r.top), width: Math.round(r.width), right: Math.round(r.right) }; };
		const cards = [...document.querySelectorAll('#settingsActivityStats .activity-stat')].map(rect);
		return {
			cards,
			values: [...document.querySelectorAll('#settingsActivityStats .activity-stat-value')].map(node => node.textContent),
			watching: document.querySelectorAll('#settingsWatchingNow .activity-entry').length,
			identity: Boolean(document.querySelector('#settingsWatchingNow .identity-account')),
			icons: document.querySelectorAll('#settingsWatchingNow .device-icon').length,
			pageOverflow: document.documentElement.scrollWidth - window.innerWidth
		};
	})()`);
	await screenshot('settings-watching-desktop.png');
	await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
	await sleep(250);
	const settingsMobile = await evaluate(`(() => ({ pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
		columns: getComputedStyle(document.querySelector('#settingsActivityStats')).gridTemplateColumns.split(' ').length }))()`);
	await screenshot('settings-watching-mobile.png');
	results.push({ viewport: { name: 'settings', width: 1180, height: 900 }, settings, settingsMobile });

	let ready = true;
	for (const row of results.filter(entry => entry.layout)) {
		const { layout, viewport } = row;
		if (layout.statCount !== 5) ready = false;
		if (layout.statLabels.join('|') !== 'Watching now|Plays 24h|Remote IPs 24h|Failed logins 24h|Remote upload') ready = false;
		if (layout.statValues.join('|') !== '3|27|4|2|6.4 Mbps') ready = false;
		if (layout.statLabelled !== 5) ready = false;
		if (viewport.name === 'desktop') {
			if (Math.max(...layout.statRects.map(card => card.top)) - Math.min(...layout.statRects.map(card => card.top)) > 1) ready = false;
		}
		if (layout.pageOverflow > 1 || layout.bodyOverflow > 1) ready = false;
		if (layout.rowOverflow > 1) ready = false;
		if (!layout.filters || !layout.paging) ready = false;
		if (!/Europe\/London/.test(layout.totalsText) || !/Last successful sign-in/.test(layout.totalsText)) ready = false;
		if (!/Not recorded/.test(layout.browsersText)) ready = false;
		if (layout.browserHeaders.join('|') !== 'Viewer|Device|Signed in|Last seen|') ready = false;
		if (layout.totalsHeaders.join('|') !== 'Viewer|Total watched|Today|Last successful sign-in') ready = false;
		if (viewport.name === 'mobile' && !layout.titleWrapped) ready = false;
		if (layout.detailsOpen) ready = false;
		if (layout.downloadingHidden || layout.downloadRows !== 1 || layout.downloadTable) ready = false;
		if (!/Downloading episode/.test(layout.downloadText) || !/\d+%/.test(layout.downloadText) || !/Updated/.test(layout.downloadText)) ready = false;
		if (layout.historyHasDetails !== layout.historyCount) ready = false;
		if (layout.historyCount !== 50) ready = false;
		// One row per session: fewer than the raw page, live pinned exactly once,
		// and the three live active entries are all in the live group.
		if (!(layout.connectionCount > 0 && layout.connectionCount < layout.historyCount)) ready = false;
		if (layout.liveGroups !== 1 || layout.liveCount !== 3) ready = false;
		if (layout.stateDots !== layout.connectionCount) ready = false;
		if (/Signed in|Sign-in failed/.test(layout.connectionsText)) ready = false;
		if (layout.icons < 3 || layout.unknownIcons < 1) ready = false;
		if (layout.ariaLabels < layout.connectionCount) ready = false;
		if (!layout.expanded || !(layout.expandedHeight > 0)) ready = false;
		if (!row.modal.open || !row.modal.isModal || !row.modal.focusInside) ready = false;
		if (row.modal.headings.join('|') !== 'Viewer|Network|Playback|Position and times|Session history') ready = false;
		if (row.modal.historyItems < 1 || !row.modal.title) ready = false;
		if (row.modal.overflow > 1) ready = false;
		if (row.modal.scroll.scrollable && (!row.modal.scroll.open
			|| Math.abs(row.modal.scroll.after - row.modal.scroll.before) > 1)) ready = false;
		if (viewport.name === 'desktop') {
			if (!row.modal.ended?.found || !row.modal.ended.open) ready = false;
			if (!row.modal.ended?.started || !row.modal.ended?.ended) ready = false;
			if (row.modal.ended?.started === row.modal.ended?.ended) ready = false;
			const startedClock = (row.modal.ended?.started.match(/\d{2}:\d{2}/) || [])[0];
			const endedClock = (row.modal.ended?.ended.match(/\d{2}:\d{2}/) || [])[0];
			const history = row.modal.ended?.historyTimes || [];
			if (!history.length || history[0] !== startedClock) ready = false;
			if (history[history.length - 1] !== endedClock) ready = false;
		}
		if (!row.modal.closed || row.modal.focusReturned !== row.modal.key) ready = false;
	}
	const readOnlyRow = results.find(entry => entry.readOnly)?.readOnly;
	if (!readOnlyRow) ready = false;
	else {
		if (readOnlyRow.connectionCount !== 2 || readOnlyRow.liveCount !== 2) ready = false;
		if (readOnlyRow.countPill !== '2 live') ready = false;
		if (!readOnlyRow.readOnlyLine || !/Read-only statistics/.test(readOnlyRow.message)) ready = false;
		if (!readOnlyRow.tabLogsHidden || !readOnlyRow.browsersHidden || !readOnlyRow.totalsHidden) ready = false;
		if (!readOnlyRow.downloadingHidden) ready = false;
		if (/192\.0\.2|@example|Mozilla\//.test(readOnlyRow.text)) ready = false;
		if (readOnlyRow.pageOverflow > 1) ready = false;
	}
	const settingsRow = results.find(entry => entry.settings);
	if (!settingsRow) ready = false;
	else {
		if (settingsRow.settings.cards.length !== 5) ready = false;
		if (settingsRow.settings.watching < 1 || !settingsRow.settings.identity) ready = false;
		const desktopRow = results.find(entry => entry.viewport.name === 'desktop');
		// The Settings cards and the Activity pills are the same five values;
		// only the DOM shape and the labels differ.
		if (!desktopRow || JSON.stringify(settingsRow.settings.values) !== JSON.stringify(desktopRow.layout.statValues)) ready = false;
		if (!desktopRow || settingsRow.settings.watching !== desktopRow.layout.liveCount) ready = false;
		if (settingsRow.settings.pageOverflow > 1) ready = false;
		if (Math.max(...settingsRow.settings.cards.map(card => card.top)) - Math.min(...settingsRow.settings.cards.map(card => card.top)) > 1) ready = false;
		if (settingsRow.settingsMobile.pageOverflow > 1) ready = false;
		if (settingsRow.settingsMobile.columns > 3) ready = false;
	}

	const report = { ready, results };
	writeFileSync(join(outDir, 'BROWSER-ACTIVITY-096.json'), JSON.stringify(report, null, 2) + '\n');
	writeFileSync(join(outDir, 'BROWSER-ACTIVITY-096.txt'), JSON.stringify(report, null, 2) + '\n');
	console.log(JSON.stringify(report, null, 2));
	process.exitCode = ready ? 0 : 1;
} finally {
	child.kill();
	await sleep(800);
	try { rmSync(profile, { recursive: true, force: true }); } catch {}
	server.closeAllConnections();
	server.close();
}
