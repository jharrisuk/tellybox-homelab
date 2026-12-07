import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* Focused release 098 coverage for the Activity / Logs split, stable
 * newest-first ordering and refresh-safe tab/filter/pagination state. */

class Element {
	constructor(tag = 'div', document = null) {
		this.tag = tag;
		this.document = document;
		this.children = [];
		this.textContent = '';
		this.className = '';
		this.hidden = false;
		this.dataset = {};
		this.style = {};
		this.value = '';
		this.listeners = {};
		this.tabIndex = 0;
	}
	append(...items) { this.children.push(...items); }
	replaceChildren(...items) { this.children = items; }
	setAttribute(name, value) { this[name] = String(value); }
	getAttribute(name) { return this[name] === undefined ? null : String(this[name]); }
	addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
	focus() { if (this.document) this.document.activeElement = this; }
}
function fakeDocument(selectors = {}) {
	const nodes = {};
	const document = {
		hidden: false,
		activeElement: null,
		nodes,
		createElement(tag) { return new Element(tag, document); },
		createTextNode(text) { return Object.assign(new Element('text', document), { textContent: text }); },
		querySelector(key) { return nodes[key] ||= new Element('div', document); }
	};
	for (const [key, value] of Object.entries(selectors)) document.querySelector(key).value = value;
	return document;
}
function walk(root, output = []) {
	output.push(root);
	for (const child of root.children || []) walk(child, output);
	return output;
}
function textOf(root) { return walk(root).map(node => node.textContent).filter(Boolean).join(' | '); }
function buttons(root) { return walk(root).filter(node => node.tag === 'button' && node.textContent === 'Sign out'); }
async function settle() {
	await new Promise(resolve => setImmediate(resolve));
	await new Promise(resolve => setImmediate(resolve));
}
const now = Date.now();
function event(index, overrides = {}) {
	return { id: 'e' + index, type: 'playback', time: now - index * 60000, title: 'Event ' + index,
		state: 'ended', position: 60, local: false, browser: 'Mozilla/5.0 (Windows NT 10.0)', ...overrides };
}
function snapshot() {
	return {
		active: [{ title: 'Event 0', state: 'playing', position: 600, duration: 1800, updated: now - 5000,
			firstSeen: now - 120000, personName: 'Alice', local: true, home: true,
			browser: 'Mozilla/5.0 (Windows NT 10.0)' }],
		downloads: [],
		// Six raw records: two belong to the live Event 0 session (one is its
		// watch_started heartbeat) and four are distinct ended sessions.
		recent: [
			event(2, { type: 'watch_started', state: 'requested', title: 'Event 0', personName: 'Alice', local: true }),
			event(1, { title: 'Event 0', personName: 'Alice', local: true }),
			event(3, { title: 'Event 1' }),
			event(4, { title: 'Event 2' }),
			{ ...event(5, { title: 'Event 3' }), time: now - 25 * 3600000 },
			{ ...event(6, { title: 'Event 4' }), time: now - 26 * 3600000 }
		],
		browsers: [
			{ id: 'b4', personName: 'Unknown date', browser: 'Mozilla/5.0', localBrowser: false },
			{ id: 'b5', personName: 'Oldest', browser: 'Mozilla/5.0', created: now - 3 * 3600000, localBrowser: false },
			{ id: 'b2', personName: 'Tie first', browser: 'Mozilla/5.0', created: now - 2 * 3600000, localBrowser: false },
			{ id: 'b1', personName: 'Newest', browser: 'Mozilla/5.0', created: now - 3600000, localBrowser: false },
			{ id: 'b3', personName: 'Tie second', browser: 'Mozilla/5.0', created: now - 2 * 3600000, localBrowser: false }
		],
		stats: { active: 1, plays: 5, remoteIps: 1, failed: 0 }, bandwidth: null,
		viewing: { since: now, users: [] }, page: { limit: 7, offset: 0, total: 6, hasMore: false, retentionDays: 30 },
		facets: { users: [], devices: [] }, historySince: now, lastLogins: {}
	};
}

test('Activity owns the default compact view and Logs owns filters, full history and diagnostics', () => {
	const html = readFileSync(new URL('../public/activity.html', import.meta.url), 'utf8');
	assert.match(html, /role="tablist"/);
	assert.match(html, /id="tabActivity"[^>]*role="tab"[^>]*aria-selected="true"[^>]*aria-controls="activityPanel"[^>]*tabindex="0"/);
	assert.match(html, /id="tabLogs"[^>]*role="tab"[^>]*aria-selected="false"[^>]*aria-controls="logsPanel"[^>]*tabindex="-1"/);
	assert.match(html, /id="activityPanel"[^>]*role="tabpanel"[^>]*aria-labelledby="tabActivity"[^>]*tabindex="0"/);
	assert.match(html, /id="logsPanel"[^>]*role="tabpanel"[^>]*aria-labelledby="tabLogs"[^>]*tabindex="0"[^>]*hidden/);
	// One Connections timeline replaces the duplicated Watching now + Recent
	// activity sections, and keeps the Details shell for one-row-per-session.
	assert.match(html, /id="connectionsHeading"/);
	assert.match(html, /<div id="connections" class="activity-list"><\/div>/);
	assert.match(html, /id="connectionsCount"/);
	assert.doesNotMatch(html, /id="watching"/);
	assert.doesNotMatch(html, /id="watchingCount"/);
	assert.doesNotMatch(html, /id="recentPreview"/);
	assert.doesNotMatch(html, /Recent activity/);
	assert.match(html, /<dialog id="sessionDialog" class="session-dialog" aria-labelledby="sessionDialogTitle">/);
	assert.match(html, /id="sessionDialogTitle"/);
	assert.match(html, /id="connectionsHeading">Connections</);
	assert.match(html, /One row per playback session, newest first\. A connection does not prove someone is watching\./);
	assert.match(html, /<summary>About this page<\/summary>/);
	assert.match(html, /id="openLogs"/);
	assert.match(html, /id="history"/);
	const connections = html.indexOf('id="connectionsHeading"');
	const browsers = html.indexOf('id="browsers"');
	const totals = html.indexOf('id="viewingTotals"');
	const logs = html.indexOf('id="logsPanel"');
	assert.ok(connections > 0 && connections < browsers && browsers < totals, 'Connections leads the Activity tab');
	assert.ok(logs > totals, 'the full log panel follows the Activity panel and is hidden by default');
});

test('tabs, sorting, preview and refresh preserve selection, filter and pagination', async () => {
	const document = fakeDocument({ '#filter': 'all' });
	const calls = [];
	const context = {
		document, Node: Element,
		fetch: async url => { calls.push(url); return { ok: true, json: async () => snapshot() }; },
		setInterval() {}, setTimeout() {}, clearTimeout() {}
	};
	for (const file of ['../public/activity-summary.js', '../public/activity.js']) {
		vm.runInNewContext(readFileSync(new URL(file, import.meta.url), 'utf8'), context);
	}
	await settle();

	const activityTab = document.querySelector('#tabActivity');
	const downloadsTab = document.querySelector('#tabDownloads');
	const logsTab = document.querySelector('#tabLogs');
	const activityPanel = document.querySelector('#activityPanel');
	const logsPanel = document.querySelector('#logsPanel');
	const downloadsPanel = document.querySelector('#downloadsPanel');
	assert.equal(activityTab.getAttribute('aria-selected'), 'true', 'Activity is the landing tab');
	assert.equal(activityPanel.hidden, false);
	assert.equal(downloadsTab.getAttribute('aria-selected'), 'false');
	assert.equal(logsTab.getAttribute('aria-selected'), 'false');
	assert.equal(downloadsPanel.hidden, true);
	assert.equal(logsPanel.hidden, true);

	// Downloads stays one click away.
	downloadsTab.onclick();
	assert.equal(downloadsTab.getAttribute('aria-selected'), 'true');
	assert.equal(activityTab.getAttribute('aria-selected'), 'false');
	assert.equal(downloadsPanel.hidden, false);
	assert.equal(activityPanel.hidden, true);
	assert.equal(logsPanel.hidden, true);
	activityTab.onclick();
	assert.equal(activityTab.getAttribute('aria-selected'), 'true');
	assert.equal(downloadsTab.getAttribute('aria-selected'), 'false');
	assert.equal(activityPanel.hidden, false);
	assert.equal(downloadsPanel.hidden, true);
	assert.equal(logsPanel.hidden, true);

	assert.equal(document.querySelector('#recentPreview').children.length, 0, 'the old preview host is not used');
	const connections = document.querySelector('#connections');
	const rows = walk(connections).filter(node => node.tag === 'button' && /session-row/.test(node.className));
	assert.equal(rows.length, 5, 'one row per session, not one per record');
	assert.equal(new Set(rows.map(row => row.dataset.sessionKey)).size, 5, 'session keys are unique');
	assert.equal(document.querySelector('#connectionsCount').textContent, '1 live');
	assert.equal(walk(connections).filter(node => /live-group/.test(node.className)).length, 1, 'live sessions are pinned');
	assert.equal(walk(connections).filter(node => node.tag === 'h3' && /act-day/.test(node.className)).length >= 1, true, 'ended sessions are day-grouped');
	assert.match(textOf(connections), /Event 0/);
	assert.doesNotMatch(textOf(connections), /Started watching/, 'watch_started is history, never a duplicate row');
	assert.equal(document.querySelector('#history').children.length, 6, 'Logs keeps every raw record');
	assert.match(textOf(document.querySelector('#history')), /Event 0/);

	assert.doesNotMatch(calls[0], /group=sessions/, 'the first request is the raw Logs page');
	assert.match(calls[1], /group=sessions/, 'Connections asks the server to fold sessions');

	const ids = buttons(document.querySelector('#browsers')).map(button => button.dataset.browserId);
	assert.deepEqual(ids, ['b1', 'b2', 'b3', 'b5', 'b4'], 'newest first, stable tie, unknown last');

	// Pagination changes the offset and refreshes through the server.
	document.querySelector('#historyNext').onclick();
	await settle();
	assert.ok(calls.slice(-2).some(url => /offset=50/.test(url)), 'the raw Logs page advanced');
	assert.ok(calls.slice(-2).some(url => /group=sessions/.test(url)), 'Connections is refreshed too');

	logsTab.onclick();
	assert.equal(logsTab.getAttribute('aria-selected'), 'true');
	assert.equal(activityTab.getAttribute('aria-selected'), 'false');
	assert.equal(logsPanel.hidden, false);
	assert.equal(activityPanel.hidden, true);

	document.querySelector('#filter').value = 'login';
	document.querySelector('#filter').focus();
	await context.refresh();
	await settle();
	assert.equal(logsTab.getAttribute('aria-selected'), 'true', 'refresh keeps the selected tab');
	assert.equal(logsPanel.hidden, false);
	assert.equal(document.querySelector('#filter').value, 'login', 'refresh keeps the filter');
	const logsCall = calls.slice(-2).find(url => /type=login/.test(url));
	assert.ok(logsCall, 'the raw Logs request carries the filter');
	assert.match(logsCall, /offset=50/);
	assert.equal(document.activeElement, document.querySelector('#filter'), 'refresh does not steal focus');

	// The Activity shortcut switches to Logs without resetting state.
	activityTab.onclick();
	document.querySelector('#openLogs').onclick();
	assert.equal(logsTab.getAttribute('aria-selected'), 'true');
	assert.equal(logsPanel.hidden, false);

	// Arrow keys move and activate the neighbouring tab with focus.
	activityTab.focus();
	const keydown = activityTab.listeners.keydown[0];
	assert.ok(keydown, 'tab keyboard handler is installed');
	keydown({ key: 'ArrowRight', preventDefault() {} });
	assert.equal(logsTab.getAttribute('aria-selected'), 'true');
	assert.equal(document.activeElement, logsTab);
	keydown({ key: 'Home', preventDefault() {} });
	assert.equal(activityTab.getAttribute('aria-selected'), 'true');
	assert.equal(document.activeElement, activityTab);
});
