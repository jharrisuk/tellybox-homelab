/* Release 131: Activity Connections rows and the session detail dialog.
 *
 * These tests drive the real activity.js against a small but stateful DOM so
 * the behaviours the browser cannot easily be trusted to keep are pinned:
 *  - one row per session, the live pin and day grouping;
 *  - the modal re-renders in place across a refresh, gains the stale line when
 *    the session disappears, and never closes itself;
 *  - focus returns to the invoking row on close and survives a refresh;
 *  - the inline <details> fallback is used when showModal is unavailable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createActivity } from '../activity.mjs';

class Element {
	constructor(tag = 'div', document = null) {
		this.tag = tag;
		this.ownerDocument = document;
		this.children = [];
		this.textContent = '';
		this.className = '';
		this.hidden = false;
		this.disabled = false;
		this.dataset = {};
		this.style = {};
		this.value = '';
		this.attributes = {};
		this.listeners = {};
		this.parentNode = null;
		this.open = false;
	}
	append(...items) {
		for (const item of items) {
			if (item && typeof item === 'object' && item.tag) item.parentNode = this;
			this.children.push(item);
		}
	}
	replaceChildren(...items) {
		for (const child of this.children) if (child && typeof child === 'object' && child.tag) child.parentNode = null;
		this.children = [];
		this.append(...items);
	}
	setAttribute(name, value) { this.attributes[name] = String(value); this[name] = String(value); }
	getAttribute(name) { return this.attributes[name] === undefined ? null : this.attributes[name]; }
	addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
	dispatch(name, event = {}) { for (const handler of this.listeners[name] || []) handler({ target: this, ...event }); }
	focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
	showModal() { this.open = true; }
	close() { if (!this.open) return; this.open = false; this.dispatch('close'); }
	remove() {
		const parent = this.parentNode;
		if (!parent) return;
		parent.children = parent.children.filter(child => child !== this);
		this.parentNode = null;
	}
	insertAdjacentElement(position, node) {
		const parent = this.parentNode;
		if (!parent) return;
		const index = parent.children.indexOf(this);
		node.parentNode = parent;
		parent.children.splice(index + 1, 0, node);
	}
}

function walk(root, output = []) {
	if (!root) return output;
	output.push(root);
	for (const child of root.children || []) {
		if (child && typeof child === 'object' && child.tag) walk(child, output);
	}
	return output;
}
function textOf(root) { return walk(root).map(node => node.textContent).filter(Boolean).join(' | '); }

function createDocument() {
	const nodes = new Map();
	const document = {
		hidden: false, visibilityState: 'visible', activeElement: null,
		createElement(tag) { return new Element(tag, document); },
		createTextNode(text) { const node = new Element('text', document); node.textContent = text; return node; },
		querySelector(selector) {
			if (selector.startsWith('.')) {
				const name = selector.slice(1);
				for (const node of nodes.values()) {
					const found = walk(node).find(candidate => candidate.className
						&& String(candidate.className).split(/\s+/).includes(name));
					if (found) return found;
				}
				return null;
			}
			if (!nodes.has(selector)) nodes.set(selector, new Element(selector === '#sessionDialog' ? 'dialog' : 'div', document));
			return nodes.get(selector);
		},
		querySelectorAll(selector) {
			if (selector === '[data-session-key]') {
				const host = nodes.get('#connections');
				return host ? walk(host).filter(node => node.dataset && node.dataset.sessionKey) : [];
			}
			return [];
		},
		addEventListener() {}
	};
	return document;
}

const now = Date.now();
function row(sessionId, id, overrides = {}) {
	return { id, sessionId, type: 'playback', time: now - 3600000, updated: now - 3000000,
		title: 'Film ' + sessionId, state: 'ended', position: 900, duration: 3600,
		personName: 'Alice', local: false, mediaRoute: 'relay', browser: 'Mozilla/5.0 (Windows NT 10.0)',
		ip: '203.0.113.9', method: 'hls', ...overrides };
}
function snapshot(overrides = {}) {
	const recent = overrides.recent || [
		row('s1', 'e1'),
		{ ...row('s2', 'e2', { title: 'Film s2', time: now - 1800000, updated: now - 1700000,
			position: 300, duration: 1800, state: 'failed' }), reason: 'Origin returned 503 - no playable stream found' }
	];
	return {
		active: overrides.active || [], recent, downloads: [], browsers: [],
		stats: { active: 0, plays: 2, remoteIps: 1, failed: 0 }, bandwidth: null,
		viewing: { since: now, users: [] },
		page: { limit: 200, offset: 0, total: recent.length, hasMore: false },
		facets: { users: [], devices: [] }, historySince: now, lastLogins: {}
	};
}

async function settle() {
	for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve));
}

async function start({ dialog = true } = {}) {
	const document = createDocument();
	const state = { logs: snapshot(), sessions: snapshot() };
	const calls = [];
	const context = {
		document, Node: Element, location: { hash: '' },
		fetch: async url => {
			calls.push(String(url));
			const body = String(url).includes('group=sessions') ? state.sessions : state.logs;
			return { ok: true, status: 200, json: async () => body };
		},
		setInterval() { return 1; }, setTimeout() { return 1; }, clearTimeout() {},
		addEventListener() {}
	};
	if (dialog) context.HTMLDialogElement = function HTMLDialogElement() {};
	vm.runInNewContext(readFileSync(new URL('../public/activity-summary.js', import.meta.url), 'utf8'), context);
	vm.runInNewContext(readFileSync(new URL('../public/activity.js', import.meta.url), 'utf8'), context);
	await settle();
	return { context, document, state, calls };
}

function rowsOf(document) {
	return walk(document.querySelector('#connections')).filter(node => node.tag === 'button' && /session-row/.test(node.className));
}

function summaryHarness() {
	const document = createDocument();
	const context = { document, Node: Element };
	vm.runInNewContext(readFileSync(new URL('../public/activity-summary.js', import.meta.url), 'utf8'), context);
	return { lib: context.TellyboxActivitySummary, document };
}

test('one row per session, live pinned first, with day grouping', async () => {
	const { context, document, state } = await start();
	const live = row('s1', 'e1', { title: 'Live film', state: 'playing', updated: now - 5000, position: 60, duration: 3600 });
	state.sessions = snapshot({ active: [live], recent: [live, row('s2', 'e2')] });
	state.logs = state.sessions;
	await context.refresh();
	const rows = rowsOf(document);
	assert.equal(rows.length, 2, 'two sessions make two rows');
	assert.equal(rows[0].getAttribute('aria-haspopup'), 'dialog');
	const host = document.querySelector('#connections');
	assert.ok(host.children[0].className.includes('live-group'), 'the live group is pinned first');
	assert.match(textOf(host), /Live now/);
	assert.match(textOf(host), /Live film/);
	assert.equal(document.querySelector('#connectionsCount').textContent, '1 live');
	assert.doesNotMatch(textOf(host), /Started watching/, 'watch_started is never a duplicate row');
	assert.ok(walk(host).some(node => node.tag === 'h3' && /act-day/.test(node.className)), 'ended sessions are day-grouped');
});

test('the modal opens, updates in place, never closes on refresh and gains the stale line', async () => {
	const { context, document, state } = await start();
	const rows = rowsOf(document);
	assert.equal(rows.length, 2);
	const opener = rows.find(row => /Film s1/.test(textOf(row)));
	assert.ok(opener, 'the s1 session row exists');
	const key = opener.dataset.sessionKey;
	opener.focus();
	opener.dispatch('click');
	const dialog = document.querySelector('#sessionDialog');
	assert.equal(dialog.open, true, 'the row opened the native dialog');
	assert.equal(document.querySelector('#sessionDialogTitle').textContent, 'Film s1');
	const body = document.querySelector('#sessionDialogBody');
	for (const heading of ['Viewer', 'Network', 'Playback', 'Position and times', 'Session history']) {
		assert.match(textOf(body), new RegExp(heading.replace(/ /g, '\\s')), 'the modal has a ' + heading + ' section');
	}
	assert.match(textOf(body), /IP address/);
	assert.match(textOf(body), /Watched 15:00 of 1:00:00/);

	// A refresh updates the body in place and does not close the dialog.
	state.sessions = snapshot({ recent: [
		row('s1', 'e1', { position: 1200, updated: now - 10000 }),
		row('s2', 'e2', { title: 'Film s2', state: 'failed', position: 300, duration: 1800, reason: 'Origin returned 503' })
	] });
	await context.refresh();
	assert.equal(dialog.open, true, 'a refresh never closes the open modal');
	assert.equal(document.querySelector('#sessionDialogTitle').textContent, 'Film s1');
	assert.match(textOf(document.querySelector('#sessionDialogBody')), /Watched 20:00 of 1:00:00/, 'the body was re-rendered with the new position');
	assert.equal(document.querySelector('#sessionDialogStale').hidden, true);

	// The session leaves the retained window: keep the last known values and
	// explain the staleness instead of yanking the dialog closed.
	state.sessions = snapshot({ recent: [row('s2', 'e2', { title: 'Film s2' })] });
	await context.refresh();
	assert.equal(dialog.open, true, 'a missing session does not close the modal');
	assert.equal(document.querySelector('#sessionDialogStale').hidden, false);
	assert.match(textOf(document.querySelector('#sessionDialogBody')), /Watched 20:00 of 1:00:00/, 'the last known values stay');

	// Restore the row, then close: focus returns to the invoking session row.
	state.sessions = snapshot({ recent: [row('s1', 'e1', { position: 1200 })] });
	await context.refresh();
	assert.equal(dialog.open, true);
	dialog.close();
	assert.equal(dialog.open, false);
	assert.equal(document.activeElement.dataset.sessionKey, key, 'focus returns to the session row');
});

test('focus on a session row survives the list rebuild', async () => {
	const { context, document } = await start();
	const rows = rowsOf(document);
	const key = rows[1].dataset.sessionKey;
	rows[1].focus();
	assert.equal(document.activeElement.dataset.sessionKey, key);
	await context.refresh();
	assert.equal(document.activeElement.dataset.sessionKey, key, 'the rebuilt row with the same key keeps focus');
});

test('without showModal the row opens an inline details panel with the same content', async () => {
	const { document } = await start({ dialog: false });
	const rows = rowsOf(document);
	rows[0].dispatch('click');
	const host = document.querySelector('#connections');
	const panel = walk(host).find(node => node.tag === 'details' && /session-fallback/.test(node.className));
	assert.ok(panel, 'the fallback panel is rendered inline after the row');
	assert.equal(panel.open, true);
	assert.match(textOf(panel), /Session history/);
	assert.match(textOf(panel), /An IP address|IP address/);
	rowsOf(document)[0].dispatch('click');
	assert.equal(walk(host).some(node => /session-fallback/.test(node.className)), false, 'a second activation closes it');
});

test('UK day labels are Today, Yesterday, then the weekday date', () => {
	const context = { document: createDocument() };
	vm.runInNewContext(readFileSync(new URL('../public/activity-summary.js', import.meta.url), 'utf8'), context);
	const lib = context.TellyboxActivitySummary;
	const fixed = Date.UTC(2026, 11, 6, 12, 0, 0); // Sunday 6 December 2026
	assert.equal(lib.dayLabelFor(lib.ukDayKey(fixed), fixed), 'Today');
	assert.equal(lib.dayLabelFor(lib.ukDayKey(fixed - 86400000), fixed), 'Yesterday');
	assert.equal(lib.dayLabelFor(lib.ukDayKey(Date.UTC(2026, 11, 3, 12, 0, 0)), fixed), 'Thursday 3 December 2026');
});

test('a grouped ended session ends at its last heartbeat, not at its start', () => {
	const { lib, document } = summaryHarness();
	const at = Date.UTC(2026, 11, 6, 14, 0, 0); // 14:00 London (GMT in December)
	const start = at - 3 * 3600000; // 11:00
	const end = at - 2 * 3600000; // 12:00
	const base = { type: 'playback', personName: 'Alice', local: false, state: 'ended',
		position: 1000, duration: 3600, browser: 'Mozilla/5.0 (Windows NT 10.0)' };
	const recent = [
		{ ...base, id: 'g1', sessionId: 'conn-ended', title: 'Ended film', startedAt: start, time: start, updated: end },
		// A later session, so the past-session order is observable.
		{ ...base, id: 'g2', sessionId: 'conn-newer', title: 'Later film', startedAt: at - 3600000,
			time: at - 3600000, updated: at - 1800000 }
	];
	const sessions = lib.buildSessions({ recent, active: [] }, at);
	assert.equal(sessions.length, 2);
	const ended = sessions.find(session => session.sessionId === 'conn-ended');
	assert.equal(ended.start, start, 'start is the session start');
	assert.equal(ended.end, end, 'end is the ended record updated, not its start time');
	assert.notEqual(ended.end, ended.start, 'the started/ended times differ');
	// The past list sorts by last activity: conn-newer at 13:30 before conn-ended at 12:00.
	assert.deepEqual([...sessions.map(session => session.sessionId)], ['conn-newer', 'conn-ended']);

	const detail = lib.renderSessionDetail(ended);
	const nodes = walk(detail);
	const label = nodes.findIndex(node => node.textContent === 'Ended');
	assert.ok(label >= 0, 'the dialog has an Ended row');
	assert.ok(nodes[label + 1].textContent.startsWith(lib.fullTime(end)), 'the Ended text is the last heartbeat');
	assert.ok(!nodes[label + 1].textContent.startsWith(lib.fullTime(start)), 'the Ended text is never the start');

	// Session history agrees with the Started/Ended rows: first at the start,
	// last at the last heartbeat.
	const history = lib.sessionHistory(ended);
	assert.equal(history[0].time, start, 'the first history item is the session start');
	assert.equal(history[0].state, 'requested');
	assert.equal(history[history.length - 1].time, end, 'the last history item is the ended time');
	assert.equal(history[history.length - 1].state, 'ended');
});

test('a live session history always ends with a now item at the heartbeat', () => {
	const { lib } = summaryHarness();
	const at = Date.now();
	const start = at - 3600000;
	const identity = { title: 'Live film', personName: 'Alice', local: true, home: true,
		browser: 'Mozilla/5.0 (Windows NT 10.0)' };
	const recent = [{ ...identity, id: 'e1', sessionId: 'live-1', type: 'playback', state: 'playing',
		time: start, updated: start, startedAt: start, position: 60, duration: 3600 }];
	const active = [{ ...identity, sessionId: 'live-1', state: 'playing', position: 600, duration: 3600,
		time: start, updated: at }];
	const session = lib.buildSessions({ recent, active }, at)[0];
	assert.equal(session.live, true);
	const history = lib.sessionHistory(session);
	assert.equal(history.length, 2, 'the recorded state plus a now item');
	assert.equal(history[0].time, start);
	assert.equal(history[0].state, 'playing');
	assert.equal(history[1].time, at, 'the now item is stamped at the live heartbeat');
	assert.equal(history[1].state, 'playing', 'the now item is appended even when the state is unchanged');
});

test('a live fallback session older than six hours merges into one row', () => {
	const { lib, document } = summaryHarness();
	const at = Date.now();
	const start = at - 7 * 3600000;
	const identity = { title: 'Long film', personName: 'Alice', local: true, home: true,
		browser: 'Mozilla/5.0 (Windows NT 10.0)' };
	// No sessionId: the client fallback path. The active entry carries time as
	// its start and updated as its heartbeat, more than six hours apart.
	const snapshot = {
		recent: [{ ...identity, id: 'r1', type: 'playback', state: 'requested', time: start, updated: start, position: 0, duration: 3600 }],
		active: [{ ...identity, state: 'playing', position: 60, duration: 3600, time: start, updated: at }]
	};
	const sessions = lib.buildSessions(snapshot, at);
	assert.equal(sessions.length, 1, 'the heartbeat is not used as the session start');
	assert.equal(sessions[0].live, true);
	assert.equal(sessions[0].start, start);
	assert.equal(sessions[0].events.length, 1);

	const host = document.querySelector('#connections');
	lib.renderConnections(host, snapshot, { now: at });
	const rows = walk(host).filter(node => node.tag === 'button' && /session-row/.test(node.className));
	assert.equal(rows.length, 1, 'the list shows one row, not a live duplicate');
	assert.equal(rows[0].dataset.sessionKey, sessions[0].key);
});

test('when the focused session disappears, focus moves to the nearest surviving row', async () => {
	const { context, document, state } = await start();
	const rows = rowsOf(document);
	assert.equal(rows.length, 2);
	const goneKey = rows[0].dataset.sessionKey;
	const survivorKey = rows[1].dataset.sessionKey;
	rows[0].focus();
	state.sessions = snapshot({ recent: [row('s1', 'e1')] });
	await context.refresh();
	assert.notEqual(document.activeElement.dataset.sessionKey, goneKey);
	assert.equal(document.activeElement.dataset.sessionKey, survivorKey, 'focus lands on the nearest surviving row');
});

test('empty diagnostic sections are omitted and media_request is not a session', () => {
	const { lib } = summaryHarness();
	const at = Date.now();
	const sparse = { id: 'sparse', type: 'playback', title: 'Sparse film', state: 'ended',
		time: at - 600000, updated: at - 60000, startedAt: at - 600000, position: 0, duration: 0,
		personName: 'Alice', local: true, browser: 'Mozilla/5.0 (Windows NT 10.0)' };
	const sessions = lib.buildSessions({ recent: [sparse], active: [] }, at);
	assert.equal(sessions.length, 1);
	const headings = lib.sessionSections(sessions[0]).map(section => section.children[0].textContent);
	assert.ok(!headings.includes('Playback'), 'an empty Playback section leaves no bare heading');
	assert.ok(headings.includes('Viewer'));
	assert.ok(headings.includes('Network'));
	assert.ok(headings.includes('Position and times'));
	assert.ok(headings.includes('Session history'), 'history keeps its fallback row');
	// A library request is not a playback session, even in grouped mode.
	const request = { id: 'req', type: 'media_request', title: 'Requested film', state: 'requested',
		time: at, updated: at, personName: 'Alice', local: true };
	assert.equal(lib.buildSessions({ recent: [request], active: [] }, at).length, 0);
});

test('downloading rows use the session-row anatomy and an empty list clears the host', () => {
	const { lib, document } = summaryHarness();
	const snapshot = { downloads: [{
		title: 'Downloading film', state: 'downloading', personName: 'Alice', local: true, home: true,
		mediaRoute: 'local', browser: 'Mozilla/5.0 (Windows NT 10.0)', bytes: 50, totalBytes: 100,
		updated: Date.now() - 12000
	}] };
	const host = document.querySelector('#downloading');
	assert.equal(lib.renderDownloadRows(host, snapshot), 1);
	const row = host.children[0];
	assert.equal(row.className, 'session-row session-row-static');
	assert.match(textOf(row), /Downloading/);
	assert.match(textOf(row), /Downloading film/);
	assert.match(textOf(row), /Account: Alice/);
	assert.match(textOf(row), /Desktop web/);
	assert.match(textOf(row), /Local · LAN/);
	assert.match(textOf(row), /50% - 50 B of 100 B/);
	assert.match(textOf(row), /Updated \d+s ago/);
	assert.ok(walk(row).some(node => typeof node.getAttribute === 'function' && node.getAttribute('role') === 'progressbar'));
	assert.equal(lib.renderDownloadRows(host, { downloads: [] }), 0);
	assert.equal(host.children.length, 0, 'an empty list leaves no stale rows');
});

test('a grouped response keys by sessionId, uses startedAt and never applies the six-hour gap', () => {
	const context = { document: createDocument() };
	vm.runInNewContext(readFileSync(new URL('../public/activity-summary.js', import.meta.url), 'utf8'), context);
	const lib = context.TellyboxActivitySummary;
	const at = Date.now();
	const base = { type: 'playback', title: 'Binge film', personName: 'Alice', local: false,
		browser: 'Mozilla/5.0 (Windows NT 10.0)', state: 'ended', position: 600, duration: 3600 };
	const recent = [
		{ ...base, id: 'g1', sessionId: 'conn-1', startedAt: at - 9 * 3600000, time: at - 8 * 3600000, updated: at - 8 * 3600000 },
		// Same connection, seven hours later: the fallback heuristic would split
		// this pair, but the sessionId is authoritative.
		{ ...base, id: 'g2', sessionId: 'conn-1', startedAt: at - 9 * 3600000, time: at - 3600000, updated: at - 3600000 },
		{ ...base, id: 'g3', sessionId: 'conn-2', title: 'Other film', startedAt: at - 2 * 3600000, time: at - 2 * 3600000, updated: at - 2 * 3600000 }
	];
	const sessions = lib.buildSessions({ recent, active: [] }, at);
	assert.equal(sessions.length, 2, 'two sessionIds make two sessions');
	const first = sessions.find(session => session.sessionId === 'conn-1');
	assert.ok(first);
	assert.equal(first.events.length, 2, 'defensive duplicates with one sessionId stay one session');
	assert.equal(first.start, at - 9 * 3600000, 'startedAt wins over the row time');
	// Prove the same rows without a sessionId would be split by the 6 h rule.
	const stripped = { recent: recent.filter(entry => entry.sessionId === 'conn-1').map(entry => ({ ...entry, sessionId: undefined })), active: [] };
	assert.equal(lib.buildSessions(stripped, at).length, 2, 'the fallback heuristic splits the same events');
});

test('the real grouped API carries sessionId and startedAt into one client session while Logs stays raw', t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-activity-merge-131-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const activity = createActivity(directory);
	const item = { Id: 'episode-merge-131', Name: 'Merge episode', SeriesName: 'Merge series',
		Type: 'Episode', RunTimeTicks: 3600 * 1e7 };
	activity.begin('conn-live', { personId: 'a'.repeat(32), personName: 'Alice', local: false,
		browser: 'Mozilla/5.0 (Windows NT 10.0)' }, item);
	activity.update('conn-live', { heartbeat: true, state: 'playing', position: 12 });
	activity.record('login_success', { personId: 'a'.repeat(32), personName: 'Alice' });
	activity.flush();

	const grouped = activity.snapshot({ group: 'sessions' });
	const row = grouped.recent.find(entry => entry.sessionId === 'conn-live');
	assert.ok(row, 'the grouped row carries the connection key');
	assert.equal(typeof row.startedAt, 'number', 'the grouped row carries startedAt');
	assert.equal(grouped.recent.filter(entry => entry.type === 'watch_started').length, 0, 'watch_started is folded into the session row');
	const loginRow = grouped.recent.find(entry => entry.type === 'login_success');
	assert.ok(loginRow, 'non-playback records pass through');
	assert.ok(!('sessionId' in loginRow), 'non-playback records stay unchanged');

	const plain = activity.snapshot();
	assert.ok(plain.recent.some(entry => entry.type === 'watch_started' && entry.sessionId === 'conn-live'),
		'the raw Logs feed keeps the watch_started record');
	assert.ok(plain.recent.filter(entry => entry.type === 'playback').every(entry => !('startedAt' in entry)),
		'the raw feed has no startedAt field');
	assert.ok(plain.page.total > grouped.page.total, 'raw records outnumber sessions');

	const context = { document: createDocument() };
	vm.runInNewContext(readFileSync(new URL('../public/activity-summary.js', import.meta.url), 'utf8'), context);
	const lib = context.TellyboxActivitySummary;
	const sessions = lib.buildSessions({ active: grouped.active, recent: grouped.recent }, Date.now());
	assert.equal(sessions.length, 1, 'the grouped payload is one connection');
	assert.equal(sessions[0].sessionId, 'conn-live');
	assert.equal(sessions[0].start, row.startedAt, 'the client uses the server startedAt');
	assert.equal(sessions[0].live, true);
	assert.equal(sessions[0].state, 'playing');
});

test('the markup keeps the dialog shell and the exact reference copy', () => {	const html = readFileSync(new URL('../public/activity.html', import.meta.url), 'utf8');
	assert.match(html, /<dialog id="sessionDialog" class="session-dialog" aria-labelledby="sessionDialogTitle">/);
	assert.match(html, /<button class="session-dialog-close" id="sessionDialogClose" type="button" aria-label="Close">/);
	assert.match(html, /An IP address is a connection, not a person\. Unknown identity stays unknown\./);
	assert.match(html, /<summary>About this page<\/summary>/);
	assert.match(html, /Full retained history \(30 days, up to 5,000 records\) with search, filters and paging is in the Logs tab\./);
	// Repo copy rule: hyphens, not em dashes, and three dots rather than a
	// single ellipsis glyph in the new Activity copy.
	const connections = html.slice(html.indexOf('id="connectionsHeading"'), html.indexOf('id="browsersHeading"'));
	const about = html.slice(html.indexOf('id="aboutActivity"'), html.indexOf('</details>', html.indexOf('id="aboutActivity"')));
	for (const block of [connections, about]) {
		assert.doesNotMatch(block, /\u2014/, 'no em dash in the new copy');
		assert.doesNotMatch(block, /\u2026/, 'no single ellipsis glyph in the new copy');
	}
});
