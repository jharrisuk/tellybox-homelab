/* Release 140: one loading schedule for every web surface.
 *
 * The gate itself is the product decision (nothing under 300 ms, skeleton to
 * 2 s, a quiet label to 10 s, then an explanation with a retry), so it is
 * tested against the real loading-gate.js source with fake timers rather than
 * a copy of the logic. The copy and motion checks pin the thread that ties the
 * surfaces together: three ASCII dots, one 1.8 s opacity pulse, and a skeleton
 * radius that equals the settled component's.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const read = name => readFileSync(publicDirectory + name, 'utf8');

const gateSource = read('loading-gate.js');

// A deterministic clock. The gate only uses setTimeout/clearTimeout, so the
// real source runs unchanged with those two names shadowed.
function rig() {
	const queue = [];
	let now = 0;
	let nextId = 0;
	const clock = {
		setTimeout(fn, delay) {
			const id = ++nextId;
			queue.push({ id, at: now + Number(delay), fn });
			return id;
		},
		clearTimeout(id) {
			const index = queue.findIndex(timer => timer.id === id);
			if (index >= 0) queue.splice(index, 1);
		},
		advance(ms) {
			now += ms;
			for (const timer of [...queue].sort((a, b) => a.at - b.at)) {
				if (timer.at > now) continue;
				const index = queue.findIndex(candidate => candidate.id === timer.id);
				if (index < 0) continue;
				queue.splice(index, 1);
				timer.fn();
			}
		},
		get pending() { return queue.length; }
	};
	const sandbox = {};
	const factory = new Function('globalThis', 'setTimeout', 'clearTimeout',
		gateSource + '\nreturn globalThis.TellyboxLoading;');
	return { clock, api: factory(sandbox, clock.setTimeout, clock.clearTimeout) };
}

function recorder() {
	const calls = [];
	return {
		calls,
		handlers: {
			skeleton: () => calls.push(['skeleton']),
			label: text => calls.push(['label', text]),
			retry: text => calls.push(['retry', text])
		}
	};
}

test('the gate thresholds are 300 ms, 2 s and 10 s', () => {
	const { api } = rig();
	assert.equal(api.SKELETON_AFTER_MS, 300);
	assert.equal(api.LABEL_AFTER_MS, 2000);
	assert.equal(api.RETRY_AFTER_MS, 10000);
	assert.equal(api.LABEL, 'Still loading...');
	assert.equal(api.EXPLANATION, 'Taking longer than expected.');
});

test('an immediate resolve shows nothing, even long after the wait ended', () => {
	const { api, clock } = rig();
	const { calls, handlers } = recorder();
	const gate = api.armLoadingTimers(handlers);
	gate.settle();
	assert.equal(gate.phase, 'settled');
	clock.advance(60000);
	assert.deepEqual(calls, [], 'a fast answer must never paint a loading state');
	assert.equal(clock.pending, 0, 'every timer is cancelled on settle');
});

test('299 ms shows nothing and 400 ms shows the skeleton', () => {
	const first = rig();
	const early = recorder();
	first.api.armLoadingTimers(early.handlers);
	first.clock.advance(299);
	assert.deepEqual(early.calls, [], 'nothing may flash before the 300 ms gate');

	const second = rig();
	const late = recorder();
	second.api.armLoadingTimers(late.handlers);
	second.clock.advance(400);
	assert.deepEqual(late.calls, [['skeleton']], 'a 400 ms wait shows the skeleton and no words');
});

test('3 s shows the skeleton with the quiet label, 11 s adds the explanation and retry', () => {
	const { api, clock } = rig();
	const { calls, handlers } = recorder();
	api.armLoadingTimers(handlers);
	clock.advance(3000);
	assert.deepEqual(calls, [['skeleton'], ['label', 'Still loading...']],
		'between 2 s and 10 s the skeleton carries one quiet label');

	clock.advance(8000);
	assert.deepEqual(calls, [
		['skeleton'],
		['label', 'Still loading...'],
		['retry', 'Taking longer than expected.']
	], 'after 10 s the label becomes an explanation with a retry');
});

test('the gated root records its phase and is cleaned up on settle', () => {
	const { api } = rig();
	const root = { dataset: {} };
	const gate = api.armLoadingTimers({ root });
	assert.equal(root.dataset.tbLoading, 'armed');
	gate.settle();
	assert.equal(root.dataset.tbLoading, undefined, 'settled surfaces must not stay hidden');
});

test('cancel clears every timer, is idempotent and never fires a phase', () => {
	const { api, clock } = rig();
	const { calls, handlers } = recorder();
	const gate = api.armLoadingTimers(handlers);
	assert.equal(clock.pending, 3, 'all three thresholds are armed together');
	gate.cancel();
	assert.equal(clock.pending, 0, 'cancel clears every pending timer');
	assert.equal(gate.phase, 'cancelled');
	clock.advance(60000);
	assert.deepEqual(calls, [], 'a cancelled surface must never paint later');
	gate.cancel();
	gate.settle();
	assert.equal(gate.phase, 'cancelled', 'cancel is idempotent and wins over a late settle');
	assert.deepEqual(calls, []);
});

test('F1: switching away from Live TV cancels the guide gate before its timers fire', () => {
	// The real app.js guide helpers, sliced out with a tiny DOM so the scenario
	// is the production sequence: arm the first-load gate, switch library, wait.
	const app = read('app.js');
	const start = app.indexOf('let guideLoadingGate = null;');
	const end = app.indexOf('async function loadGuide(');
	assert.ok(start > 0 && end > start, 'guide gate helpers must be present in app.js');
	const source = app.slice(start, end);

	const { api, clock } = rig();
	const created = [];
	const appended = [];
	const status = { textContent: 'Live TV', hidden: false, dataset: {}, after(node) { appended.push(node); } };
	const document = { getElementById: id => created.find(node => node.id === id) || null };
	const element = (tag, className, text) => {
		const node = {
			tag, className, textContent: text || '', id: '', hidden: true, disabled: false,
			remove() { const index = created.indexOf(node); if (index >= 0) created.splice(index, 1); }
		};
		created.push(node);
		return node;
	};
	const $ = selector => (selector === '#status' ? status : null);
	const factory = new Function('armLoadingTimers', 'element', '$', 'document', 'loadGuide',
		source + '\nreturn { clearGuideStatusRetry, settleGuideLoading, showGuideStatusRetry, arm(value) { guideLoadingGate = value; }, gate() { return guideLoadingGate; } };');
	const module = factory(api.armLoadingTimers, element, $, document, () => {});

	const gate = api.armLoadingTimers({
		root: status,
		label: () => { status.hidden = false; status.textContent = 'Still loading...'; },
		retry: () => { status.hidden = false; status.textContent = 'Taking longer than expected.'; module.showGuideStatusRetry(); }
	});
	module.arm(gate);

	// The viewer opens Films: loadItems() calls this before writing its own line.
	module.clearGuideStatusRetry();
	status.textContent = 'Finding something good...';
	status.hidden = false;

	clock.advance(11000);
	assert.equal(status.textContent, 'Finding something good...', 'the next view owns the status line');
	assert.equal(status.hidden, false);
	assert.equal(created.length, 0, 'no guide Try again button may appear on another view');
	assert.equal(appended.length, 0, 'nothing is inserted beside the status line');
	assert.equal(gate.phase, 'cancelled', 'clearGuideStatusRetry settles the gate it owns');
	assert.equal(clock.pending, 0);
});

test('F3: a replaced surface abandons its own gate instead of painting into it', () => {
	const { api, clock } = rig();
	const calls = [];
	const root = {
		dataset: {}, isConnected: true,
		setAttribute(name, value) { this[name] = value; },
		removeAttribute(name) { delete this[name]; }
	};
	api.armLoadingTimers({ root, skeleton: () => calls.push('skeleton'), label: () => calls.push('label'), retry: () => calls.push('retry') });
	clock.advance(350);
	root.isConnected = false;
	clock.advance(20000);
	assert.deepEqual(calls, ['skeleton'], 'only the phase before replacement painted');
	assert.equal(clock.pending, 0, 'the detached gate stops its own clock');
});

test('F5: the gate marks the loading region busy and clears it on settle or cancel', () => {
	const { api } = rig();
	const root = { dataset: {}, setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; } };
	const busy = { setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; } };
	const gate = api.armLoadingTimers({ root, busy });
	assert.equal(busy['aria-busy'], 'true');
	assert.equal(root['aria-busy'], undefined, 'only the busy region is marked');
	gate.settle();
	assert.equal(busy['aria-busy'], undefined, 'settling clears the busy state');

	const cancelled = api.armLoadingTimers({ root });
	root['aria-busy'] = 'true';
	cancelled.cancel();
	assert.equal(root['aria-busy'], undefined, 'cancelling clears the busy state too');
});

test('F2: a home transport notice settles the rail gate before painting itself', () => {
	const app = read('app.js');
	const start = app.indexOf('function showHomeTransportNotice(message) {');
	const end = app.indexOf('function clearHomeTransportNotice()');
	assert.ok(start > 0 && end > start, 'transport notice must exist');
	const body = app.slice(start, end);
	const settleAt = body.indexOf('settleHomeSkeletonGate()');
	assert.ok(settleAt > 0, 'the notice must settle the rail gate');
	assert.ok(settleAt < body.indexOf('const feed ='), 'settling comes before the notice is read or painted');
	assert.ok(settleAt < body.indexOf('if (!feed || !status) return;'), 'settling comes before the early return');
});

test('F5: the discover panel names itself only when its label is visible', () => {
	const discover = read('discover.js');
	assert.ok(!discover.includes("box.setAttribute('aria-label', label);"), 'no eager aria-label on insert');
	assert.ok(discover.includes("box.setAttribute('aria-label', message);"), 'the label is announced with the words');
	assert.ok(/label: \(\) => announce\(label \|\| loadingApi\.LABEL\)/.test(discover), 'the label phase announces');
});

test('MF1: the coming-soon fallback dots render elements, not literal words', () => {
	// This page's helper is element(tag, className, text); passing the class in
	// the text slot printed "loading-dots" when loading-gate.js was absent.
	const source = read('coming-soon.js');
	const start = source.indexOf('const loadingApi = window.TellyboxLoading || null;');
	const end = source.indexOf('function loadingPanel(label)');
	assert.ok(start > 0 && end > start, 'coming-soon dots helper must exist');
	const created = [];
	const element = (tag, className = '', text = '') => {
		const node = {
			tag, className, textContent: text, children: [], attributes: {},
			setAttribute(name, value) { this.attributes[name] = value; },
			append(...kids) { this.children.push(...kids); }
		};
		created.push(node);
		return node;
	};
	const factory = new Function('window', 'document', 'element',
		source.slice(start, end) + '\nreturn loadingDots;');
	const host = factory({}, {}, element)();
	assert.equal(host.className, 'loading-dots');
	assert.equal(host.textContent, '', 'the container carries no words');
	assert.deepEqual(host.children.map(dot => [dot.className, dot.textContent]),
		[['loading-dot', ''], ['loading-dot', ''], ['loading-dot', '']]);
});

test('MF2: retrying one discover shelf leaves its siblings loading', async () => {
	const source = read('discover.js');
	const start = source.indexOf('// Retry one provider shelf inside the current generation.');
	const end = source.indexOf('function openProvider(');
	assert.ok(start > 0 && end > start, 'the per-shelf retry helper must exist');
	assert.ok(!/loadProviderShelf\(provider, ?holder, ?\+\+state\.generation/.test(source),
		'no shelf retry may bump the shared generation');

	const state = { generation: 7, mode: 'services' };
	const pending = new Map();
	const holderA = { shelved: null, parts: [], replaceChildren(...nodes) { this.parts = nodes; } };
	const holderB = { shelved: null, parts: [], replaceChildren(...nodes) { this.parts = nodes; } };
	const api = route => new Promise(resolve => { pending.set(route.split('/').pop(), resolve); });
	const factory = new Function('state', 'loadingPanel', 'api', 'shelfSignal', 'shelf', 'openProvider', 'retryable', 'switchMode',
		source.slice(start, end) + '\nreturn { retryProviderShelf, loadProviderShelf };');
	const module = factory(
		state,
		() => ({ replaceChildren() {} }),
		api,
		() => undefined,
		(name, items, holder) => { holder.shelved = { name, count: items.length }; },
		() => {}, () => {}, () => {}
	);

	// Two shelves start in the same generation; the first is retried, then the
	// second. The first must still render when its response lands.
	const first = module.retryProviderShelf({ id: 'a', name: 'Alpha' }, holderA, 'note');
	const second = module.retryProviderShelf({ id: 'b', name: 'Beta' }, holderB, 'note');
	assert.equal(state.generation, 7, 'a shelf retry never bumps the shared generation');

	pending.get('a')({ items: [1, 2] });
	await first;
	assert.deepEqual(holderA.shelved, { name: 'Alpha', count: 2 }, 'the earlier shelf still renders');
	pending.get('b')({ items: [3] });
	await second;
	assert.deepEqual(holderB.shelved, { name: 'Beta', count: 1 }, 'the retried shelf renders too');
	assert.equal(state.generation, 7);
});

test('MF5: viewer-facing recording copy names no product', () => {
	const app = read('app.js');
	assert.ok(app.includes("'Scheduling your recording...'"), 'scheduling copy is viewer voice');
	assert.ok(app.includes("'The recording could not be completed. Open the programme for details.'"));
	assert.ok(!app.includes('Sending to Dispatcharr'), 'no Dispatcharr in the scheduling line');
	assert.ok(!app.includes('Dispatcharr could not complete this recording'), 'no Dispatcharr in the failure line');
});

test('the shared dots are three elements, never a text glyph', () => {
	const { api } = rig();
	const dots = [];
	const document = {
		createElement(tag) {
			const node = { tagName: tag, className: '', attributes: {}, children: [], setAttribute(name, value) { this.attributes[name] = value; }, append(...kids) { this.children.push(...kids); } };
			dots.push(node);
			return node;
		}
	};
	const host = api.loadingDots(document);
	assert.equal(host.className, 'loading-dots');
	assert.equal(host.attributes['aria-hidden'], 'true');
	assert.equal(host.children.length, 3);
	assert.deepEqual(host.children.map(dot => dot.className), ['loading-dot', 'loading-dot', 'loading-dot']);
	assert.ok(!host.children.some(dot => typeof dot === 'string' && /[•…]/.test(dot)));
});

// ---------------------------------------------------------------------------
// Copy and motion: the sweep that makes the surfaces agree.
// ---------------------------------------------------------------------------
const touched = [
	'app.js', 'discover.js', 'search.js', 'activity.js', 'coming-soon.js',
	'agent-popup.js', 'index.html', 'coming-soon.html', 'share-player.html',
	'style.css', 'home-124.css', 'share-player.css', 'loading-gate.js'
];

test('no single-glyph ellipsis or dead dot glyph survives in the changed web files', () => {
	for (const name of touched) {
		const text = read(name);
		assert.ok(!text.includes('\u2026'), `${name} must use three ASCII dots, never the ellipsis glyph`);
		assert.ok(!text.includes('\u2022\u2022\u2022'), `${name} must use animated dot elements, never the dead ••• string`);
	}
});

test('the loading vocabulary is the three-dot one', () => {
	const app = read('app.js');
	assert.ok(app.includes("'Loading your library...'"), 'boot first paint says Loading your library...');
	assert.ok(app.includes("'Taking longer than expected.'"), 'the over-10 s boot line is the shared explanation');
	assert.ok(app.includes("'Still loading...'") && app.includes("|| 'Taking longer than expected.'"), 'generic gate copy keeps the full stop when the helper is missing');
	assert.ok(app.includes("detailLoading('Loading details...')"));
	assert.ok(app.includes("detailLoading('Finding episodes...')"));
	assert.ok(read('search.js').includes("'Searching...'"));
	assert.ok(read('activity.js').includes("'Loading upstream streams...'"));
	assert.ok(read('activity.js').includes("'Loading downloads...'"), 'viewer copy never names qBittorrent');
	assert.ok(!/qBittorrent downloads/.test(read('activity.js')), 'no product name in a viewer-facing loading line');
});

test('one 1.8 s opacity-only pulse replaces the 1.5 s, 2.2 s and scale variants', () => {
	const css = read('style.css');
	assert.match(css, /--skeleton-pulse:\s*1\.8s/);
	assert.match(css, /@keyframes tellybox-pulse\s*\{\s*0%,\s*100%\s*\{\s*opacity:\s*\.45;?\s*\}\s*50%\s*\{\s*opacity:\s*var\(--skeleton-hi\)/);
	assert.ok(!/tellybox-skeleton-pulse/.test(css), 'the old 2.2 s keyframes name is gone');
	assert.ok(!/animation:tellybox-breathe 1\.5s/.test(css), 'the ident breathes at 1.8 s');
	assert.match(css, /@keyframes bootPulse\{0%,100%\{opacity:\.55\}50%\{opacity:1\}\}/, 'the boot pulse no longer scales');
	assert.ok(!/2\.2s ease-in-out infinite/.test(css + read('home-124.css')), 'no 2.2 s skeleton pulse survives');
});

test('skeleton radius tracks the settled component through a token', () => {
	const css = read('style.css');
	assert.match(css, /--skeleton-radius-poster:\s*9px/, 'poster skeleton radius equals .poster');
	assert.match(css, /--skeleton-radius-row:\s*12px/, 'list row skeleton radius equals .activity-entry');
	assert.match(css, /--skeleton-radius-cell:\s*8px/);
	assert.match(css, /\.home-row--skeleton \.poster \{ border-radius: var\(--skeleton-radius-poster\); \}/);
	assert.match(read('home-124.css'), /border-radius: var\(--skeleton-radius-row\)/);

	// The settled poster drops to 6 px at phone width, so the token must follow
	// inside the same media block or the corners pop when a skeleton settles.
	const phoneBlock = css.slice(css.indexOf('@media (max-width: 550px) {'));
	const phoneEnd = phoneBlock.indexOf('\n}\n');
	assert.ok(phoneEnd > 0, 'the 550 px media block must be found');
	const phone = phoneBlock.slice(0, phoneEnd);
	assert.match(phone, /:root \{ --skeleton-radius-poster: 6px; \}/, 'the skeleton poster radius follows the 6 px poster');
	assert.match(phone, /\.poster \{ border-radius: 6px; \}/, 'the settled poster is still 6 px there');
});

test('the dots stagger by 150 ms and both motions are gated by reduced motion', () => {
	const css = read('style.css');
	assert.match(css, /\.loading-dot\{[^}]*width:4px;height:4px[^}]*animation:tellybox-dot 1\.8s/);
	assert.match(css, /\.loading-dot:nth-child\(2\)\{animation-delay:\.15s\}/);
	assert.match(css, /\.loading-dot:nth-child\(3\)\{animation-delay:\.3s\}/);
	assert.ok(css.includes('.loading-dot{animation:none;opacity:1}'), 'reduced motion makes the dots static');
	assert.match(css, /prefers-reduced-motion: reduce\) \{ \.home-row--skeleton[^}]*animation: none; opacity: \.6/);
	assert.match(read('share-player.css'), /prefers-reduced-motion: reduce\) \{ \.share-loading img \{ animation:none; opacity:\.9; \} \.loading-dot \{ animation:none; opacity:1; \}/);
});

test('every page that gates a load ships the shared helper before its own script', () => {
	for (const page of ['index.html', 'discover.html', 'search.html', 'activity.html', 'coming-soon.html']) {
		const html = read(page);
		const helper = html.indexOf('/loading-gate.js');
		assert.notEqual(helper, -1, `${page} must load loading-gate.js`);
		const own = html.search(/<script src="\/(app|discover|search|activity|coming-soon)[^"]*\.js[^"]*" defer>/);
		assert.notEqual(own, -1, `${page} must load its page script`);
		assert.ok(helper < own, `${page} must load loading-gate.js first`);
	}
});

test('the ident and player markup carry three dot elements instead of a string', () => {
	for (const page of ['index.html', 'coming-soon.html', 'share-player.html']) {
		const html = read(page);
		assert.match(html, /class="loading-dots"[^>]*>\s*<span class="loading-dot"><\/span><span class="loading-dot"><\/span><span class="loading-dot"><\/span>/, `${page} must render three dot elements`);
	}
});
