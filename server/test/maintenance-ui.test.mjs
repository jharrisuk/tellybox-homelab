/* Maintenance card: the status block is the anchor, the scope explains who is
 * affected, and the action names the scope before disconnecting anyone. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../public/maintenance-settings.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

const ids = [
	'maintenanceState',
	'maintenanceStateTitle',
	'maintenanceStateDetail',
	'maintenanceScope',
	'maintenanceScopeNote',
	'maintenanceToggle',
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

function harness({ initial = { enabled: false, scope: 'both' }, post, fail = false, postFail = false } = {}) {
	const elements = Object.fromEntries(ids.map(id => [id, new Element(id)]));
	const requests = [];
	const confirms = [];
	let answer = true;
	const document = { querySelector: selector => elements[selector.replace(/^#/, '')] || null };
	vm.runInNewContext(script, {
		document,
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
		answer(value) { answer = value; }
	};
}

const scopeValue = (view, value) => { view.elements.maintenanceScope.value = value; };

test('the card reads status, then scope, then action, in that order', () => {
	const section = /<section class="settings-box" id="maintenanceSettings"[\s\S]*?<\/section>/.exec(html)?.[0] || '';
	assert.ok(section, 'the maintenance settings section exists');
	assert.match(section, /<p class="eyebrow">MAINTENANCE<\/p>/);
	assert.match(section, /<h2 id="maintenanceHeading">Maintenance mode<\/h2>/);
	assert.match(section, /<p class="maintenance-lede">Show a maintenance page instead of Tellybox\.<\/p>/);
	assert.match(section, /<strong id="maintenanceStateTitle">Checking maintenance state\.\.\.<\/strong>/);
	assert.doesNotMatch(section, /&hellip;|\u2026/, 'house copy uses three dots, not an ellipsis character');

	const stateAt = section.indexOf('id="maintenanceState"');
	const scopeAt = section.indexOf('id="maintenanceScope"');
	const actionAt = section.indexOf('id="maintenanceToggle"');
	assert.ok(stateAt > 0 && stateAt < scopeAt && scopeAt < actionAt, 'status comes before scope, which comes before the action');

	const statusTag = /<div class="maintenance-status"[^>]*>/.exec(section)?.[0] || '';
	assert.match(statusTag, /id="maintenanceState"/);
	assert.match(statusTag, /data-tone="unknown"/);
	assert.doesNotMatch(statusTag, /role=/, 'the status block is not a live region');
	assert.match(section, /<span class="maintenance-dot" aria-hidden="true"><\/span>/);

	assert.match(section, /<label class="maintenance-scope-copy" for="maintenanceScope"><strong>Who sees the maintenance page<\/strong><small>Admins can always reach Settings to turn it off\.<\/small><\/label>/);
	assert.match(section, /<select id="maintenanceScope" aria-describedby="maintenanceScopeNote"><option value="both">Everyone<\/option><option value="remote">Remote viewers<\/option><option value="local">People at home \(including your TV\)<\/option><\/select>/);
	assert.match(section, /<small class="maintenance-scope-note" id="maintenanceScopeNote" hidden>Turn maintenance off to change this\.<\/small>/);

	assert.match(section, /<p id="maintenanceMessage" role="status"><\/p>/);
	const messageAt = section.indexOf('id="maintenanceMessage"');
	assert.ok(actionAt < messageAt, 'the status message follows the action');
	assert.match(section, /<button id="maintenanceToggle" class="button primary" type="button">Turn on maintenance<\/button>/);
	assert.doesNotMatch(section, /\sstyle=/, 'no inline styles');
});

test('the status card shows live, each blocked scope, and unavailable', async () => {
	const off = harness();
	await flush();
	assert.equal(off.elements.maintenanceState.dataset.tone, 'off');
	assert.equal(off.elements.maintenanceStateTitle.textContent, 'Live');
	assert.equal(off.elements.maintenanceStateDetail.textContent, 'Everyone can watch.');
	assert.equal(off.elements.maintenanceStateDetail.hidden, false);

	for (const [scope, phrase] of [['both', 'everyone'], ['remote', 'remote viewers'], ['local', 'the home network']]) {
		const on = harness({ initial: { enabled: true, scope } });
		await flush();
		assert.equal(on.elements.maintenanceState.dataset.tone, 'on', scope);
		assert.equal(on.elements.maintenanceStateTitle.textContent, 'Maintenance on', scope);
		assert.equal(on.elements.maintenanceStateDetail.textContent, `Blocking ${phrase}.`, scope);
	}

	const down = harness({ fail: true });
	await flush();
	assert.equal(down.elements.maintenanceState.dataset.tone, 'unknown');
	assert.equal(down.elements.maintenanceStateTitle.textContent, "Can't check maintenance status.");
	assert.equal(down.elements.maintenanceStateDetail.hidden, true);
});

test('the scope locks while maintenance is on and comes back when it is off', async () => {
	const on = harness({ initial: { enabled: true, scope: 'remote' } });
	await flush();
	assert.equal(on.elements.maintenanceScope.disabled, true);
	assert.equal(on.elements.maintenanceScope.value, 'remote');
	assert.equal(on.elements.maintenanceScopeNote.hidden, false);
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
	assert.equal(view.elements.maintenanceToggle.classList.contains('primary'), true);
	assert.equal(view.elements.maintenanceToggle.classList.contains('secondary'), false);

	for (const [scope, audience, line] of [
		['both', 'everyone', 'Everyone has been disconnected.'],
		['remote', 'remote viewers', 'Remote viewers have been disconnected.'],
		['local', 'people at home', 'Viewers at home have been disconnected.']
	]) {
		const run = harness({ post: { enabled: true, scope } });
		await flush();
		scopeValue(run, scope);
		await run.elements.maintenanceToggle.onclick();
		assert.equal(run.confirms.length, 1, scope);
		assert.equal(run.confirms[0], `Show the maintenance page to ${audience}? Watching stops until you turn it off.`, scope);
		assert.equal(run.requests.at(-1).url, '/api/maintenance');
		assert.equal(run.requests.at(-1).options.method, 'POST');
		assert.deepEqual(JSON.parse(run.requests.at(-1).options.body), { enabled: true, scope });
		assert.equal(run.elements.maintenanceMessage.textContent, `Maintenance is on. ${line}`);
		assert.equal(run.elements.maintenanceToggle.textContent, 'Turn off maintenance');
		assert.equal(run.elements.maintenanceToggle.classList.contains('secondary'), true);
		assert.equal(run.elements.maintenanceToggle.classList.contains('primary'), false);
	}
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
	const view = harness({ initial: { enabled: true, scope: 'remote' }, post: { enabled: false, scope: 'remote' } });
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

test('the status card is styled by tone and stacks at 360 px', () => {
	assert.match(css, /\.maintenance-status \{[^}]*border: 1px solid var\(--line\)/);
	assert.match(css, /\.maintenance-status\[data-tone="off"\] \.maintenance-dot \{ background: var\(--green\)/);
	assert.match(css, /\.maintenance-status\[data-tone="on"\] \.maintenance-dot \{ background: #f0dfa0/);
	assert.match(css, /\.maintenance-status\[data-tone="unknown"\] \.maintenance-dot \{ background: var\(--muted\)/);
	assert.match(css, /\.maintenance-scope select:disabled \{ opacity: \.65/);
	const small = /@media \(max-width: 480px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] || '';
	assert.match(small, /\.maintenance-scope \{ flex-direction: column/);
	assert.match(small, /\.maintenance-status \{ padding: 14px/);
});
