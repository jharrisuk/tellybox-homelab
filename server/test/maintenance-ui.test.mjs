/* Maintenance card: the status block is the anchor, the scope explains who is
 * affected, the lead time and message describe a warning window, and the action
 * names the scope before disconnecting anyone. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../public/maintenance-settings.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const MINUTE = 60000;
const START = 1_700_000_000_000;

const ids = [
	'maintenanceState',
	'maintenanceStateTitle',
	'maintenanceStateDetail',
	'maintenanceScope',
	'maintenanceScopeNote',
	'maintenanceLead',
	'maintenanceCustomMessage',
	'maintenanceCountdown',
	'maintenanceToggle',
	'maintenanceSchedule',
	'maintenanceCancel',
	'maintenanceMessage'
];

class Element {
	constructor(id) {
		this.id = id;
		this.textContent = '';
		this.dataset = {};
		this.hidden = false;
		this.disabled = false;
		this.value = '';
		const classes = new Set();
		this.classes = classes;
		this.classList = {
			toggle: (name, force) => {
				const active = force === undefined ? !classes.has(name) : Boolean(force);
				if (active) classes.add(name); else classes.delete(name);
				return active;
			},
			contains: name => classes.has(name)
		};
	}
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function harness({ initial = { enabled: false, scope: 'both', startsAt: 0, message: '' }, post, fail = false, postFail = false } = {}) {
	const elements = Object.fromEntries(ids.map(id => [id, new Element(id)]));
	elements.maintenanceLead.value = '10';
	const requests = [];
	const confirms = [];
	const intervals = new Map();
	let intervalId = 0;
	let now = START;
	let answer = true;
	const document = { querySelector: selector => elements[selector.replace(/^#/, '')] || null };
	vm.runInNewContext(script, {
		document,
		Date: { now: () => now },
		setInterval: (fn, ms) => { const id = ++intervalId; intervals.set(id, fn); return id; },
		clearInterval: id => { intervals.delete(id); },
		confirm: text => { confirms.push(text); return answer; },
		fetch: async (url, options = {}) => {
			requests.push({ url, options });
			if (options.method === 'POST') {
				if (postFail) return { ok: false, status: 500, json: async () => ({ error: 'Nope.' }) };
				return { ok: true, json: async () => post || { ...initial, ...JSON.parse(options.body) } };
			}
			if (fail) return { ok: false, status: 503, json: async () => ({ error: "Can't check maintenance status." }) };
			return { ok: true, json: async () => initial };
		}
	});
	return {
		elements,
		requests,
		confirms,
		intervals,
		advance(ms) { now += ms; },
		tick() { for (const fn of intervals.values()) fn(); },
		answer(value) { answer = value; }
	};
}

const scopeValue = (view, value) => { view.elements.maintenanceScope.value = value; };
const leadValue = (view, value) => { view.elements.maintenanceLead.value = value; };

test('the card reads status, then scope, then warning controls, then action', () => {
	const section = /<section class="settings-box" id="maintenanceSettings"[\s\S]*?<\/section>/.exec(html)?.[0] || '';
	assert.ok(section, 'the maintenance settings section exists');
	assert.match(section, /<p class="eyebrow">MAINTENANCE<\/p>/);
	assert.match(section, /<h2 id="maintenanceHeading">Maintenance mode<\/h2>/);
	assert.match(section, /<p class="maintenance-lede">Show a maintenance page instead of Tellybox\.<\/p>/);
	assert.match(section, /<strong id="maintenanceStateTitle">Checking maintenance state\.\.\.<\/strong>/);
	assert.doesNotMatch(section, /&hellip;|\u2026/, 'house copy uses three dots, not an ellipsis character');

	const stateAt = section.indexOf('id="maintenanceState"');
	const scopeAt = section.indexOf('id="maintenanceScope"');
	const scheduleAt = section.indexOf('id="maintenanceLead"');
	const actionAt = section.indexOf('id="maintenanceToggle"');
	assert.ok(stateAt > 0 && stateAt < scopeAt && scopeAt < scheduleAt && scheduleAt < actionAt, 'status, scope, warning controls and the action keep their order');

	const statusTag = /<div class="maintenance-status"[^>]*>/.exec(section)?.[0] || '';
	assert.match(statusTag, /id="maintenanceState"/);
	assert.match(statusTag, /data-tone="unknown"/);
	assert.doesNotMatch(statusTag, /role=/, 'the status block is not a live region');
	assert.match(section, /<span class="maintenance-dot" aria-hidden="true"><\/span>/);

	assert.match(section, /<label class="maintenance-scope-copy" for="maintenanceScope"><strong>Who sees the maintenance page<\/strong><small>Admins can always reach Settings to turn it off\.<\/small><\/label>/);
	assert.match(section, /<select id="maintenanceScope" aria-describedby="maintenanceScopeNote"><option value="both">Everyone<\/option><option value="remote">Remote viewers<\/option><option value="local">People at home \(including your TV\)<\/option><\/select>/);
	assert.match(section, /<small class="maintenance-scope-note" id="maintenanceScopeNote" hidden>Turn maintenance off to change this\.<\/small>/);

	assert.match(section, /<select id="maintenanceLead"[^>]*><option value="0">Off \(now\)<\/option><option value="5">5 minutes<\/option><option value="10" selected>10 minutes<\/option><option value="15">15 minutes<\/option><option value="30">30 minutes<\/option><\/select>/);
	assert.match(section, /<input id="maintenanceCustomMessage" type="text" maxlength="300" placeholder="It will be back shortly\."/);
	assert.match(section, /<p class="maintenance-countdown" id="maintenanceCountdown" role="status" hidden><\/p>/);
	assert.match(section, /<button id="maintenanceCancel" class="button secondary" type="button" hidden>Cancel maintenance<\/button>/);

	assert.match(section, /<p id="maintenanceMessage" role="status"><\/p>/);
	const messageAt = section.indexOf('id="maintenanceMessage"');
	assert.ok(actionAt < messageAt, 'the status message follows the action');
	assert.match(section, /<button id="maintenanceToggle" class="button primary" type="button">Turn on maintenance<\/button>/);
	assert.doesNotMatch(section, /\sstyle=/, 'no inline styles');
});

test('the status card shows live, each blocked scope, a warning and unavailable', async () => {
	const off = harness();
	await flush();
	assert.equal(off.elements.maintenanceState.dataset.tone, 'off');
	assert.equal(off.elements.maintenanceStateTitle.textContent, 'Live');
	assert.equal(off.elements.maintenanceStateDetail.textContent, 'Everyone can watch.');
	assert.equal(off.elements.maintenanceStateDetail.hidden, false);

	for (const [scope, phrase] of [['both', 'everyone'], ['remote', 'remote viewers'], ['local', 'the home network']]) {
		const on = harness({ initial: { enabled: true, scope, startsAt: 0 } });
		await flush();
		assert.equal(on.elements.maintenanceState.dataset.tone, 'on', scope);
		assert.equal(on.elements.maintenanceStateTitle.textContent, 'Maintenance on', scope);
		assert.equal(on.elements.maintenanceStateDetail.textContent, `Blocking ${phrase}.`, scope);
	}

	const warning = harness({ initial: { enabled: true, scope: 'remote', startsAt: START + 10 * MINUTE } });
	await flush();
	assert.equal(warning.elements.maintenanceState.dataset.tone, 'warn');
	assert.equal(warning.elements.maintenanceStateTitle.textContent, 'Maintenance scheduled');
	assert.equal(warning.elements.maintenanceStateDetail.textContent, 'Starts in 10 minutes for remote viewers.');

	const down = harness({ fail: true });
	await flush();
	assert.equal(down.elements.maintenanceState.dataset.tone, 'unknown');
	assert.equal(down.elements.maintenanceStateTitle.textContent, "Can't check maintenance status.");
	assert.equal(down.elements.maintenanceStateDetail.hidden, true);
});

test('a warning shows a live countdown, hides the immediate toggle and offers Cancel', async () => {
	const view = harness({ initial: { enabled: true, scope: 'both', startsAt: START + 10 * MINUTE } });
	await flush();
	assert.equal(view.elements.maintenanceCountdown.hidden, false);
	assert.equal(view.elements.maintenanceCountdown.textContent, 'Maintenance starts in 10 minutes');
	assert.equal(view.elements.maintenanceCancel.hidden, false);
	assert.equal(view.elements.maintenanceSchedule.hidden, true);
	assert.equal(view.elements.maintenanceToggle.hidden, true);
	assert.equal(view.elements.maintenanceScope.disabled, true);
	assert.equal(view.intervals.size, 1, 'one countdown ticker is armed');

	view.advance(MINUTE);
	view.tick();
	assert.equal(view.elements.maintenanceCountdown.textContent, 'Maintenance starts in 9 minutes');
	assert.equal(view.elements.maintenanceStateDetail.textContent, 'Starts in 9 minutes for everyone.');

	view.advance(9 * MINUTE);
	view.tick();
	assert.equal(view.elements.maintenanceState.dataset.tone, 'on', 'zero flips the card to on');
	assert.equal(view.elements.maintenanceStateTitle.textContent, 'Maintenance on');
	assert.equal(view.elements.maintenanceCountdown.hidden, true);
	assert.equal(view.elements.maintenanceCancel.hidden, true);
	assert.equal(view.elements.maintenanceToggle.hidden, false);
	assert.equal(view.elements.maintenanceToggle.textContent, 'Turn off maintenance');
	assert.equal(view.intervals.size, 0, 'the ticker stops at zero');
});

test('the scope locks while maintenance is on or warning and comes back when it is off', async () => {
	for (const initial of [
		{ enabled: true, scope: 'remote', startsAt: 0 },
		{ enabled: true, scope: 'remote', startsAt: START + 10 * MINUTE }
	]) {
		const on = harness({ initial });
		await flush();
		assert.equal(on.elements.maintenanceScope.disabled, true);
		assert.equal(on.elements.maintenanceScope.value, 'remote');
		assert.equal(on.elements.maintenanceScopeNote.hidden, false);
	}
	assert.match(html, /id="maintenanceScopeNote" hidden>Turn maintenance off to change this\.<\/small>/);
	assert.doesNotMatch(script, /scope\.onchange/, 'the select no longer silently reverts');

	const off = harness();
	await flush();
	assert.equal(off.elements.maintenanceScope.disabled, false);
	assert.equal(off.elements.maintenanceScopeNote.hidden, true);
});

test('the action swaps label and weight, and turning on names the scope', async () => {
	const view = harness();
	await flush();
	assert.equal(view.elements.maintenanceToggle.textContent, 'Turn on maintenance');
	assert.equal(view.elements.maintenanceToggle.hidden, false);
	assert.equal(view.elements.maintenanceToggle.classList.contains('primary'), true);
	assert.equal(view.elements.maintenanceToggle.classList.contains('secondary'), false);

	for (const [scope, audience, line] of [
		['both', 'everyone', 'Everyone has been disconnected.'],
		['remote', 'remote viewers', 'Remote viewers have been disconnected.'],
		['local', 'people at home', 'Viewers at home have been disconnected.']
	]) {
		const run = harness({ post: { enabled: true, scope, startsAt: 0 } });
		await flush();
		scopeValue(run, scope);
		await run.elements.maintenanceToggle.onclick();
		assert.equal(run.confirms.length, 1, scope);
		assert.equal(run.confirms[0], `Show the maintenance page to ${audience}? Watching stops until you turn it off.`, scope);
		assert.equal(run.requests.at(-1).url, '/api/maintenance');
		assert.equal(run.requests.at(-1).options.method, 'POST');
		assert.deepEqual(JSON.parse(run.requests.at(-1).options.body), { enabled: true, scope, startsAt: 0, message: '' });
		assert.equal(run.elements.maintenanceMessage.textContent, `Maintenance is on. ${line}`);
		assert.equal(run.elements.maintenanceToggle.textContent, 'Turn off maintenance');
		assert.equal(run.elements.maintenanceToggle.classList.contains('secondary'), true);
		assert.equal(run.elements.maintenanceToggle.classList.contains('primary'), false);
	}
});

test('Schedule uses the chosen lead, sends the message and paints a countdown', async () => {
	const view = harness({ post: { enabled: true, scope: 'remote', startsAt: START + 5 * MINUTE, message: 'Back at 3pm.' } });
	await flush();
	scopeValue(view, 'remote');
	leadValue(view, '5');
	view.elements.maintenanceCustomMessage.value = 'Back at 3pm.';
	await view.elements.maintenanceSchedule.onclick();
	assert.equal(view.confirms.length, 1);
	assert.equal(view.confirms[0], 'Warn remote viewers and start maintenance in 5 minutes?');
	assert.deepEqual(JSON.parse(view.requests.at(-1).options.body), {
		enabled: true, scope: 'remote', startsAt: START + 5 * MINUTE, message: 'Back at 3pm.'
	});
	assert.equal(view.elements.maintenanceMessage.textContent, 'Maintenance is scheduled. Viewers will be warned for 5 minutes.');
	assert.equal(view.elements.maintenanceState.dataset.tone, 'warn');
	assert.equal(view.elements.maintenanceCountdown.textContent, 'Maintenance starts in 5 minutes');
	assert.equal(view.elements.maintenanceCancel.hidden, false);
	assert.equal(view.elements.maintenanceToggle.hidden, true);
});

test('Cancel clears the warning without a confirmation', async () => {
	const view = harness({
		initial: { enabled: true, scope: 'both', startsAt: START + 10 * MINUTE },
		post: { enabled: false, scope: 'both', startsAt: 0 }
	});
	await flush();
	await view.elements.maintenanceCancel.onclick();
	assert.equal(view.confirms.length, 0);
	assert.deepEqual(JSON.parse(view.requests.at(-1).options.body), { enabled: false, scope: 'both', startsAt: 0, message: '' });
	assert.equal(view.elements.maintenanceMessage.textContent, 'Maintenance cancelled. Tellybox is available again.');
	assert.equal(view.elements.maintenanceState.dataset.tone, 'off');
	assert.equal(view.elements.maintenanceCancel.hidden, true);
	assert.equal(view.elements.maintenanceToggle.hidden, false);
	assert.equal(view.intervals.size, 0);
});

test('Off (now) keeps the immediate toggle and hides Schedule', async () => {
	const view = harness();
	await flush();
	leadValue(view, '0');
	view.elements.maintenanceLead.onchange();
	assert.equal(view.elements.maintenanceSchedule.hidden, true);
	assert.equal(view.elements.maintenanceToggle.hidden, false);
	leadValue(view, '30');
	view.elements.maintenanceLead.onchange();
	assert.equal(view.elements.maintenanceSchedule.hidden, false);
	assert.equal(view.elements.maintenanceSchedule.textContent, 'Schedule in 30 minutes');
});

test('a custom message is restored from the state but the default is left as placeholder', async () => {
	const custom = harness({ initial: { enabled: true, scope: 'both', startsAt: 0, message: 'Back at 3pm.' } });
	await flush();
	assert.equal(custom.elements.maintenanceCustomMessage.value, 'Back at 3pm.');

	const off = harness({ initial: { enabled: false, scope: 'both', startsAt: 0, message: 'Tellybox is down for maintenance. It will be back shortly.' } });
	await flush();
	assert.equal(off.elements.maintenanceCustomMessage.value, '', 'the default sentence stays a placeholder');
});

test('cancelling the confirmation changes nothing', async () => {
	const view = harness();
	await flush();
	const before = view.requests.length;
	view.answer(false);
	await view.elements.maintenanceToggle.onclick();
	assert.equal(view.confirms.length, 1);
	assert.equal(view.requests.length, before, 'no request is sent when the confirmation is declined');
	assert.equal(view.elements.maintenanceState.dataset.tone, 'off');
});

test('turning off needs no confirmation and restores the scope', async () => {
	const view = harness({ initial: { enabled: true, scope: 'remote', startsAt: 0 }, post: { enabled: false, scope: 'remote', startsAt: 0 } });
	await flush();
	await view.elements.maintenanceToggle.onclick();
	assert.equal(view.confirms.length, 0);
	assert.equal(view.elements.maintenanceMessage.textContent, 'Maintenance is off. Tellybox is available again.');
	assert.equal(view.elements.maintenanceScope.disabled, false);
	assert.equal(view.elements.maintenanceScopeNote.hidden, true);
	assert.equal(view.elements.maintenanceState.dataset.tone, 'off');
	assert.equal(view.elements.maintenanceToggle.textContent, 'Turn on maintenance');
	assert.equal(view.elements.maintenanceToggle.disabled, false);
});

test('a failed change reports it and leaves the state alone', async () => {
	const view = harness({ postFail: true });
	await flush();
	await view.elements.maintenanceToggle.onclick();
	assert.equal(view.elements.maintenanceMessage.textContent, 'Nope.');
	assert.equal(view.elements.maintenanceState.dataset.tone, 'off');
	assert.equal(view.elements.maintenanceToggle.disabled, false);
});

test('the status card and warning controls are styled by tone and stack at 360 px', () => {
	assert.match(css, /\.maintenance-status \{[^}]*border: 1px solid var\(--line\)/);
	assert.match(css, /\.maintenance-status\[data-tone="off"\] \.maintenance-dot \{ background: var\(--green\)/);
	assert.match(css, /\.maintenance-status\[data-tone="on"\] \.maintenance-dot \{ background: #f0dfa0/);
	assert.match(css, /\.maintenance-status\[data-tone="warn"\] \.maintenance-dot \{ background: #f0dfa0/);
	assert.match(css, /\.maintenance-status\[data-tone="unknown"\] \.maintenance-dot \{ background: var\(--muted\)/);
	assert.match(css, /\.maintenance-scope select:disabled \{ opacity: \.65/);
	assert.match(css, /\.maintenance-countdown \{[^}]*color: #f0dfa0/);
	const small = /@media \(max-width: 480px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] || '';
	assert.match(small, /\.maintenance-scope \{ flex-direction: column/);
	assert.match(small, /\.maintenance-status \{ padding: 14px/);
	assert.match(small, /\.maintenance-schedule-row \{ flex-direction: column/);
});
