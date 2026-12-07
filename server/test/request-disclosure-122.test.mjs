/* Release 122: a streamable title offers one obvious action.
 *
 * The complaint was hierarchy and copy: a streamable series read as though a
 * download was mandatory. These tests drive the real renderDetails() against a
 * small stateful DOM, so the copy and the structure cannot drift apart:
 *  - exactly one primary action, and it is the stream link;
 *  - a film gets no disclosure; its request is one immediate secondary button;
 *  - the season picker is folded away, and the disclosure carries a request
 *    that is already pending;
 *  - the confirm counts what is ticked, and bulk tick appears only from three;
 *  - no download is promised anywhere, and Refresh only appears while a request
 *    is in progress or after an error;
 *  - the in-library and not-streamable layouts keep today's visible list.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = readFileSync(fileURLToPath(new URL('../public/discover.js', import.meta.url)), 'utf8');

function section(startMarker, endMarker) {
	const start = source.indexOf(startMarker);
	assert.notEqual(start, -1, 'missing marker: ' + startMarker);
	const end = source.indexOf(endMarker, start);
	assert.notEqual(end, -1, 'missing end marker: ' + endMarker);
	return source.slice(start, end);
}

const nodeSource = section('function node(tag, text, className) {', 'function retryable(');
const renderSource = section('function streamBadge(item) {', "$('#closeRequest').onclick");

// The real badge copy, so "Stream now" without a plumbing name is proven
// against the shipped implementation rather than a stub.
const labelContext = vm.createContext({});
vm.runInContext(readFileSync(fileURLToPath(new URL('../public/source-label.js', import.meta.url)), 'utf8'), labelContext);
const sourceLabel = labelContext.TellyboxSourceLabel;

class Element {
	constructor(tag, document) {
		this.tag = tag;
		this.ownerDocument = document;
		this.children = [];
		this.className = '';
		this.id = '';
		this.hidden = false;
		this.disabled = false;
		this.checked = false;
		this.value = '';
		this.type = '';
		this.href = '';
		this.attributes = {};
		this.listeners = {};
		this.parentNode = null;
	}
	get textContent() { return this.children.map(child => child.textContent).join(''); }
	set textContent(value) {
		this.children = [];
		if (value !== undefined && value !== null && String(value) !== '') {
			this.children.push({ tag: 'text', textContent: String(value), children: [] });
		}
	}
	append(...items) {
		for (const item of items) {
			const child = typeof item === 'string' ? { tag: 'text', textContent: item, children: [] } : item;
			if (child && child.tag) child.parentNode = this;
			this.children.push(child);
		}
	}
	replaceChildren(...items) {
		for (const child of this.children) if (child && child.tag) child.parentNode = null;
		this.children = [];
		this.append(...items);
	}
	insertBefore(node, reference) {
		const index = this.children.indexOf(reference);
		if (node && node.tag) node.parentNode = this;
		if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
	}
	setAttribute(name, value) { this.attributes[name] = String(value); }
	getAttribute(name) { return this.attributes[name] === undefined ? null : this.attributes[name]; }
	addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
	async dispatch(name, event = {}) {
		const handler = this['on' + name];
		if (typeof handler === 'function') await handler({ target: this, ...event });
		for (const listener of this.listeners[name] || []) await listener({ target: this, ...event });
	}
	async click() { await this.dispatch('click'); }
	focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
}

function createDocument() {
	const nodes = new Map([['#requestBody', new Element('div', null)]]);
	const document = {
		activeElement: null,
		createElement(tag) { return new Element(tag, document); },
		createTextNode(text) { return { tag: 'text', textContent: String(text), children: [] }; },
		querySelector(selector) { return nodes.get(selector) || null; }
	};
	nodes.get('#requestBody').ownerDocument = document;
	return document;
}

function walk(root, output = []) {
	if (!root) return output;
	output.push(root);
	for (const child of root.children || []) walk(child, output);
	return output;
}
function elements(root) { return walk(root).filter(node => node.tag && node.tag !== 'text'); }
// "Rendered" means the hidden subtree is skipped, the way a browser does it.
function visible(root) {
	const output = [];
	(function visit(node) {
		if (!node || node.tag === 'text' || node.hidden) return;
		output.push(node);
		for (const child of node.children || []) visit(child);
	})(root);
	return output;
}
function classesOf(node) { return String(node.className || '').split(/\s+/).filter(Boolean); }
function textOf(root) { return elements(root).map(node => node.textContent).join(' | '); }
function focusables(root) {
	return visible(root).filter(node => ['button', 'a', 'input'].includes(node.tag) && !node.disabled && !(node.tag === 'a' && !node.href));
}
function toggleOf(body) { return elements(body).find(node => classesOf(node).includes('local-copy-toggle')); }
function panelOf(body) { return elements(body).find(node => node.id === 'localCopyPanel'); }
function statusOf(body) { return elements(body).find(node => node.tag === 'p' && node.getAttribute('role') === 'status'); }
function buttonTextOf(root) { return elements(root).filter(node => node.tag === 'button').map(node => node.textContent); }
function confirmOf(root) {
	return elements(root).filter(node => node.tag === 'button' && classesOf(node).includes('secondary') && !classesOf(node).includes('local-copy-toggle')).at(-1);
}
function rowOf(root, prefix) { return elements(root).find(node => node.tag === 'span' && node.textContent.startsWith(prefix)); }
function primaryOf(root) { return visible(root).filter(node => classesOf(node).includes('primary')); }

function render(item, result = { message: 'Request sent.', created: true, item: { statusLabel: 'Requested' } }) {
	const document = createDocument();
	const body = document.querySelector('#requestBody');
	const apiCalls = [];
	const state = { mode: 'trending', detailGeneration: 0 };
	const factory = new Function(
		'document', 'state', '$', 'jserverUI', 'sourceLabel', 'TellyboxTaste', 'poster', 'api', 'load', 'showDetails',
		'saveHandoffState', 'armListOrigin',
		nodeSource + '\n' + renderSource + '\nreturn renderDetails;'
	);
	const renderDetails = factory(
		document,
		state,
		selector => document.querySelector(selector),
		{ status: label => String(label || 'Requested'), ratings: () => document.createElement('span') },
		sourceLabel,
		{ controls: () => { const group = document.createElement('div'); group.className = 'taste-controls'; group.append('Like', 'Not for me'); return group; } },
		() => document.createElement('span'),
		async (route, payload) => {
			apiCalls.push({ route, payload });
			if (result instanceof Error) throw result;
			return result;
		},
		async () => {},
		async () => {},
		() => {},
		() => {}
	);
	renderDetails(item);
	return { document, body, apiCalls, state };
}

function season(number, overrides = {}) {
	return { number, name: 'Season ' + number, year: '2019', episodes: 8, status: 1, statusLabel: 'Not requested', requestable: true, ...overrides };
}
function tvItem(overrides = {}) {
	return {
		type: 'tv', id: 42, title: 'Example Show', date: '2019-03-01', overview: 'A show.', cast: [], ratings: {},
		vodId: 'vod-42', watchId: null, vodAvailable: true, status: 1, statusLabel: 'Not requested',
		seasons: [season(1), season(2)],
		...overrides
	};
}
function filmItem(overrides = {}) {
	return {
		type: 'movie', id: 7, title: 'Example Film', date: '2021-05-04', overview: 'A film.', cast: [], ratings: {},
		vodId: 'vod-7', watchId: null, vodAvailable: true, status: 1, statusLabel: 'Not requested', requestable: true,
		...overrides
	};
}
async function openPanel(body) { await toggleOf(body).click(); }

test('a streamable series has exactly one primary action and it is the stream link', () => {
	const { body } = render(tvItem());
	const primaries = primaryOf(body);
	assert.equal(primaries.length, 1, 'one primary action, not two');
	assert.equal(primaries[0].tag, 'a');
	assert.equal(primaries[0].textContent, '▶ Browse streamed episodes');
	assert.equal(primaries[0].href, '/?item=vod-42&from=discover');
	assert.match(textOf(body), /Plays from the stream\. Nothing is downloaded\./);
	assert.doesNotMatch(textOf(body), /Prefer a local copy/, 'the old nudge is gone');
	assert.equal(buttonTextOf(body).includes('Refresh status'), false, 'a plain panel has nothing to refresh');
});

test('the season picker is folded away until its disclosure opens', async () => {
	const { body, document } = render(tvItem());
	const toggle = toggleOf(body);
	const panel = panelOf(body);
	assert.ok(toggle, 'the disclosure button exists');
	assert.ok(panel, 'the panel has the stable id');
	assert.equal(toggle.getAttribute('aria-expanded'), 'false');
	assert.equal(toggle.getAttribute('aria-controls'), 'localCopyPanel');
	assert.equal(panel.hidden, true, 'the panel starts collapsed');
	assert.equal(visible(body).includes(panel), false, 'and is out of the accessibility tree');
	assert.equal(body.children.indexOf(panel), body.children.indexOf(toggle) + 1, 'the panel follows its button');
	assert.equal(visible(body).some(node => node.tag === 'input'), false, 'no season checkbox is on screen before the click');
	const chevron = elements(toggle).find(node => classesOf(node).includes('local-copy-chevron'));
	assert.ok(chevron, 'the disclosure shows a chevron');
	assert.equal(chevron.textContent, '▸');
	assert.equal(chevron.getAttribute('aria-hidden'), 'true');

	toggle.focus();
	await toggle.click();
	assert.equal(toggle.getAttribute('aria-expanded'), 'true');
	assert.equal(panel.hidden, false);
	assert.equal(visible(body).includes(panel), true);
	assert.equal(visible(body).filter(node => node.tag === 'input').length, 2, 'both seasons appear once opened');
	assert.equal(document.activeElement, toggle, 'focus stays on the button');

	await toggle.click();
	assert.equal(toggle.getAttribute('aria-expanded'), 'false');
	assert.equal(panel.hidden, true);
	assert.equal(visible(body).includes(panel), false);
});

test('a streamable film has no disclosure: one primary and one immediate secondary', () => {
	const { body } = render(filmItem());
	const primaries = primaryOf(body);
	assert.equal(primaries.length, 1);
	assert.equal(primaries[0].textContent, '▶ Stream now');
	assert.equal(primaries[0].href, '/?item=vod-7&from=discover');
	assert.equal(toggleOf(body), undefined, 'films do not get the disclosure');
	assert.equal(panelOf(body), undefined, 'and no season panel');
	const request = elements(body).find(node => node.tag === 'button' && node.textContent === 'Add to local collection');
	assert.ok(request, 'the film request button is kept');
	assert.ok(classesOf(request).includes('secondary'), 'secondary, because the stream is the primary');
	assert.equal(request.disabled, false, 'it acts immediately');
	assert.equal(statusOf(body).textContent, '', 'the status line starts silent');
});

test('the disclosure label carries a request that is already pending', async () => {
	const { body } = render(tvItem({
		status: 3, statusLabel: 'Requested',
		seasons: [season(1, { status: 3, statusLabel: 'Requested', requestable: false }), season(2)]
	}));
	const toggle = toggleOf(body);
	assert.equal(toggle.textContent.trim(), '▸Requested - on the list');
	await openPanel(body);
	const panel = panelOf(body);
	const first = elements(panel).filter(node => node.tag === 'label')[0];
	assert.equal(first.textContent, 'Season 1 · 8 episodes · requested');
	assert.equal(first.children[0].disabled, true, 'a requested season cannot be ticked again');
	const second = elements(panel).filter(node => node.tag === 'label')[1];
	assert.equal(second.textContent, 'Season 2 · 8 episodes', 'a default row says nothing about status');
	assert.equal(buttonTextOf(body).includes('Refresh status'), true, 'a pending request can be refreshed');
});

test('the confirm counts its selection', async () => {
	const { body } = render(tvItem());
	await openPanel(body);
	let confirm = confirmOf(body);
	assert.equal(confirm.textContent, 'Add seasons', 'nothing ticked');
	assert.equal(confirm.disabled, true);
	assert.ok(classesOf(confirm).includes('secondary'), 'the confirm is never the primary');

	const inputs = elements(panelOf(body)).filter(node => node.tag === 'input');
	inputs[1].checked = true;
	await inputs[1].dispatch('change');
	confirm = confirmOf(body);
	assert.equal(confirm.textContent, 'Add season 2');
	assert.equal(confirm.disabled, false);

	inputs[0].checked = true;
	await inputs[0].dispatch('change');
	assert.equal(confirmOf(body).textContent, 'Add 2 seasons');
});

test('Select all appears only with three or more tickable seasons', async () => {
	const two = render(tvItem());
	await openPanel(two.body);
	assert.equal(buttonTextOf(panelOf(two.body)).includes('Select all'), false, 'two seasons do not need a bulk tick');

	const three = render(tvItem({ seasons: [season(1), season(2), season(3)] }));
	await openPanel(three.body);
	const panel = panelOf(three.body);
	assert.equal(buttonTextOf(panel).includes('Select all'), true);
	const all = elements(panel).find(node => node.tag === 'button' && node.textContent === 'Select all');
	await all.click();
	assert.equal(elements(panel).filter(node => node.tag === 'input').every(node => node.checked), true, 'it ticks every available season');
	assert.equal(confirmOf(three.body).textContent, 'Add 3 seasons');
});

test('season rows show the episode count and only a non-default status', async () => {
	const { body } = render(tvItem());
	await openPanel(body);
	const panel = panelOf(body);
	assert.equal(rowOf(panel, 'Season 1').textContent, 'Season 1 · 8 episodes');
	assert.doesNotMatch(textOf(panel), /2019/, 'the per-season year is gone');
	assert.doesNotMatch(textOf(panel), /not requested/i);
	assert.doesNotMatch(textOf(panel), /add to the list/i);
});

test('the old copy is gone from the source and from the default panel', async () => {
	for (const phrase of ['Prefer a local copy', 'Add it once', 'download a copy', 'Local copy available', 'Add seasons to local collection', 'Select all available to request']) {
		assert.equal(source.includes(phrase), false, 'removed: ' + phrase);
	}
	const { body } = render(tvItem());
	await openPanel(body);
	assert.doesNotMatch(textOf(body), /download a copy/);
	assert.match(textOf(body), /Optional\. It plays from the stream either way\. Adding keeps a copy in your collection, and new episodes are added automatically\./);
	assert.match(textOf(body), /Choose seasons/);
});

test('the source line is not repeated for a streamed title and the badge drops the transport name', () => {
	const plain = render(tvItem());
	assert.doesNotMatch(textOf(plain.body), /Streamed/, 'no duplicate "Streamed" source line');
	assert.match(textOf(plain.body), /Stream now/, 'the badge names the action');
	assert.doesNotMatch(textOf(plain.body), /Dispatcharr/, 'the transport is not repeated');
	const upstream = render(tvItem({ vodProvider: 'Digital (Maximus)' }));
	assert.match(textOf(upstream.body), /Stream now · Digital \(Maximus\)/, 'a real provider is still named');
});

test('a successful confirm announces the result and takes focus off the disabled button', async () => {
	const { body, document, apiCalls } = render(tvItem());
	await openPanel(body);
	const input = elements(panelOf(body)).find(node => node.tag === 'input');
	input.checked = true;
	await input.dispatch('change');
	const confirm = confirmOf(body);
	confirm.focus();
	await confirm.click();
	assert.deepEqual(apiCalls[0].payload, { type: 'tv', id: 42, seasons: [1] });
	const status = statusOf(body);
	assert.equal(status.textContent, "It's on the list. When a copy arrives, it'll be waiting in your collection.");
	assert.equal(document.activeElement, status, 'focus moves to the status line');
	assert.equal(confirm.disabled, true);
	assert.equal(toggleOf(body).textContent.includes('Requested - on the list'), true, 'the disclosure now reads as pending');
});

test('a duplicate request and an error both use the action copy', async () => {
	const duplicate = render(tvItem(), { message: 'Those seasons are already tracked.', created: false, item: { statusLabel: 'Requested' } });
	await openPanel(duplicate.body);
	const input = elements(panelOf(duplicate.body)).find(node => node.tag === 'input');
	input.checked = true;
	await input.dispatch('change');
	await confirmOf(duplicate.body).click();
	assert.equal(statusOf(duplicate.body).textContent, 'Already on the list.');
	assert.match(toggleOf(duplicate.body).textContent, /Requested - on the list/, 'a duplicate also leaves the disclosure reading as pending');

	const failed = render(tvItem(), new Error('The request could not be saved.'));
	await openPanel(failed.body);
	const retryInput = elements(panelOf(failed.body)).find(node => node.tag === 'input');
	retryInput.checked = true;
	await retryInput.dispatch('change');
	await confirmOf(failed.body).click();
	assert.equal(statusOf(failed.body).textContent, 'The request could not be saved. Please try again in a moment.');
	assert.equal(buttonTextOf(failed.body).includes('Refresh status'), true, 'Refresh appears after an error');
	assert.equal(confirmOf(failed.body).disabled, false, 'the selection can be sent again');
});

test('a title in the library keeps its visible season list', async () => {
	const { body } = render(tvItem({
		watchId: 'lib-42',
		seasons: [
			season(1, { status: 5, statusLabel: 'Available', requestable: false }),
			season(2),
			season(3, { status: 3, statusLabel: 'Requested', requestable: false })
		]
	}));
	assert.equal(toggleOf(body), undefined, 'the in-library list is never collapsed');
	const legend = elements(body).find(node => node.tag === 'legend');
	assert.equal(legend.textContent, 'Seasons');
	const available = rowOf(body, 'Season 1');
	assert.match(available.textContent, /^Season 1 · 8 episodes · in your collection/);
	const open = elements(available).find(node => node.tag === 'a' && node.textContent === 'Open season →');
	assert.ok(open, 'an available season still opens directly');
	assert.equal(open.href, '/?item=lib-42&season=1&from=discover');
	assert.equal(rowOf(body, 'Season 3').textContent, 'Season 3 · 8 episodes · requested');
	const requested = elements(body).find(node => node.tag === 'label' && node.textContent.startsWith('Season 3'));
	assert.equal(requested.children[0].disabled, true, 'a requested season is not tickable');
	const missing = elements(body).find(node => node.tag === 'label' && node.textContent.startsWith('Season 2'));
	assert.equal(missing.children[0].disabled, false, 'a missing season is');
	const confirm = confirmOf(body);
	assert.equal(confirm.textContent, 'Add missing seasons');
	assert.ok(classesOf(confirm).includes('secondary'));
	missing.children[0].checked = true;
	await missing.children[0].dispatch('change');
	assert.equal(confirmOf(body).textContent, 'Add missing season 2');
	assert.equal(statusOf(body).textContent, 'Local episodes play first. Add any missing seasons above.');
});

test('a title with no stream and no copy opens its picker and makes the request the primary', () => {
	const { body } = render(tvItem({ vodId: null, vodAvailable: false, statusLabel: 'Not requested' }));
	assert.equal(visible(body).filter(node => node.tag === 'a' && classesOf(node).includes('primary')).length, 0, 'no stream link to be primary');
	const fieldset = elements(body).find(node => node.tag === 'fieldset');
	assert.ok(fieldset && fieldset.hidden === false, 'the season picker is open by default');
	const request = elements(body).find(node => node.tag === 'button' && /^Add seasons?$/.test(node.textContent));
	assert.ok(request, 'the request button exists');
	assert.ok(classesOf(request).includes('primary'), 'and it is the primary action');
	assert.equal(request.parentNode, elements(body).find(node => classesOf(node).includes('request-actions')), 'the request sits below the open list');
	assert.equal(elements(fieldset).find(node => node.tag === 'legend').textContent, 'Choose seasons');
	assert.match(textOf(body), /Not streamable yet\. Add it and we'll put it in your collection when a copy is available\./);
	assert.equal(statusOf(body).textContent, '', 'nothing is promised before the action');
	assert.equal(buttonTextOf(body).includes('Refresh status'), false);
});

test('the taste controls close the panel', () => {
	const { body } = render(tvItem());
	assert.equal(body.children[body.children.length - 1].className, 'taste-controls');
});
