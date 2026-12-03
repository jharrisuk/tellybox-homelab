import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const preferencesSource = readFileSync(new URL('../public/viewer-preferences.js', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const navigationSource = readFileSync(new URL('../public/navigation.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const discoverHtml = readFileSync(new URL('../public/discover.html', import.meta.url), 'utf8');
const searchHtml = readFileSync(new URL('../public/search.html', import.meta.url), 'utf8');
const settingsHtml = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8');
const preferencesHtml = readFileSync(new URL('../public/preferences.html', import.meta.url), 'utf8');

function checkbox() {
	return { checked: false, onchange: null };
}

function preferenceContext(storage) {
	const english = checkbox(), autoplay = checkbox(), skipIntros = checkbox();
	const states = {}, resets = {};
	const node = map => key => map[key] || (map[key] = { textContent: '', hidden: true, onclick: null });
	const state = node(states), reset = node(resets);
	const context = vm.createContext({
		localStorage: {
			getItem: key => storage.has(key) ? storage.get(key) : null,
			setItem: (key, value) => storage.set(key, value),
			removeItem: key => storage.delete(key)
		},
		document: {
			querySelector: selector => {
				if (selector === '#englishSubtitles') return english;
				if (selector === '#autoNext') return autoplay;
				if (selector === '#skipIntros') return skipIntros;
				const stateKey = /^\[data-preference-state="(.+)"\]$/.exec(selector);
				if (stateKey) return state(stateKey[1]);
				const resetKey = /^\[data-preference-reset="(.+)"\]$/.exec(selector);
				if (resetKey) return reset(resetKey[1]);
				return null;
			}
		}
	});
	vm.runInContext(preferencesSource, context);
	return { context, english, autoplay, skipIntros, states, resets };
}

test('shared viewer preferences persist all three keys and restore on refresh', () => {
	const storage = new Map();
	const first = preferenceContext(storage);
	assert.equal(first.english.checked, false);
	assert.equal(first.autoplay.checked, false);
	assert.equal(first.skipIntros.checked, false);
	first.english.checked = true; first.english.onchange();
	first.autoplay.checked = true; first.autoplay.onchange();
	first.skipIntros.checked = true; first.skipIntros.onchange();
	assert.equal(storage.get('tellybox-english'), 'true');
	assert.equal(storage.get('tellybox-autoplay'), 'true');
	assert.equal(storage.get('tellybox-skip-intros'), 'true');
	const refreshed = preferenceContext(storage);
	assert.equal(refreshed.english.checked, true, 'a refresh restores English subtitles');
	assert.equal(refreshed.autoplay.checked, true, 'a refresh restores autoplay');
	assert.equal(refreshed.skipIntros.checked, true, 'a refresh restores intro skipping');
});

test('viewer preferences inherit server defaults until a local choice is saved or reset', () => {
	const storage = new Map();
	const first = preferenceContext(storage);
	first.context.TellyboxViewerPreferences.apply({ englishSubtitles: true, autoNext: true, skipIntros: false });
	assert.equal(first.english.checked, true, 'missing override inherits a true server default');
	assert.equal(first.autoplay.checked, true, 'missing override inherits autoplay');
	assert.equal(first.skipIntros.checked, false, 'missing override inherits a false server default');
	storage.set('tellybox-english', 'false');
	first.context.TellyboxViewerPreferences.render();
	assert.equal(first.english.checked, false, 'an explicit false choice overrides a true server default');
	assert.equal(first.states.englishSubtitles.textContent, 'Saved for this browser.');
	assert.equal(first.resets.englishSubtitles.hidden, false);
	first.resets.englishSubtitles.onclick();
	assert.equal(first.english.checked, true, 'the reset control resumes inheritance');
	assert.equal(storage.has('tellybox-english'), false, 'reset does not seed a local value');
	assert.equal(first.states.englishSubtitles.textContent, 'Using the server default (on).');
	storage.set('tellybox-english', 'not-a-choice');
	first.context.TellyboxViewerPreferences.render();
	assert.equal(first.english.checked, true, 'an invalid local value is not treated as an override');
	first.context.TellyboxViewerPreferences.apply(undefined);
	assert.equal(first.autoplay.checked, false, 'missing server defaults fail safely to off');
});

test('the player resolves all three saved choices through the server defaults helper', () => {
	const start = appSource.indexOf('// PLAYBACK_DEFAULTS_START');
	const end = appSource.indexOf('// PLAYBACK_DEFAULTS_END', start);
	const skipStart = appSource.indexOf('function skipIntrosEnabled()');
	const skipEnd = appSource.indexOf("window.addEventListener('storage'", skipStart);
	assert.ok(start >= 0 && end > start, 'missing playback defaults helper');
	assert.ok(skipStart >= 0 && skipEnd > skipStart, 'missing skipIntrosEnabled helper');
	const storage = new Map();
	const context = vm.createContext({
		localStorage: {
			getItem: key => storage.has(key) ? storage.get(key) : null,
			setItem: (key, value) => storage.set(key, value)
		}
	});
	vm.runInContext(appSource.slice(start, end) + '\n' + appSource.slice(skipStart, skipEnd), context);
	assert.equal(context.skipIntrosEnabled(), false);
	vm.runInContext('serverPlaybackDefaults.skipIntros = true', context);
	assert.equal(context.skipIntrosEnabled(), true, 'a missing override inherits the server default');
	storage.set('tellybox-skip-intros', 'false');
	assert.equal(context.skipIntrosEnabled(), false, 'an explicit false choice overrides the server default');
	storage.delete('tellybox-skip-intros');
	assert.equal(context.skipIntrosEnabled(), true, 'resetting resumes inheritance');
	vm.runInContext('serverPlaybackDefaults.skipIntros = "yes"', context);
	assert.equal(context.skipIntrosEnabled(), false, 'an invalid server value fails safely to off');
	assert.equal(appSource.includes("querySelector('#skipIntros')"), false);
	assert.ok(appSource.includes("normalisePlaybackDefaults(capabilities.playbackDefaults)"));
	assert.ok(appSource.includes("playbackPreference('tellybox-english', 'englishSubtitles')"));
});

test('the dedicated preferences page has only viewer controls and no admin scripts', () => {
	for (const id of ['englishSubtitles', 'autoNext', 'skipIntros']) assert.ok(preferencesHtml.includes(`id="${id}"`), id);
	assert.ok(preferencesHtml.includes('/viewer-preferences.js'));
	assert.ok(preferencesHtml.includes('Watching settings'));
	assert.ok(preferencesHtml.includes('data-preference-reset="englishSubtitles"'), 'viewer reset control is present');
	assert.ok(preferencesHtml.includes('Use server defaults'));
	for (const admin of ['settings.js', 'installation-settings.js', 'dispatcharr-settings.js', 'people.js', 'apps.js', 'admin-downloads.js', 'server-health.js', 'auth.js', 'playback-defaults-settings.js']) {
		assert.equal(preferencesHtml.includes(admin), false, 'preferences page must not load ' + admin);
	}
	assert.equal(indexHtml.includes('id="skipIntros"'), false, 'the player must not contain the intro toggle');
	assert.ok(settingsHtml.includes('id="skipIntros"'), 'local Settings > Watching keeps the control');
	assert.ok(settingsHtml.includes('id="englishSubtitles"'), 'local Settings > Watching keeps English subtitles');
	assert.ok(settingsHtml.includes('id="autoNext"'), 'local Settings > Watching keeps autoplay');
	for (const id of ['serverDefaultEnglish', 'serverDefaultAutoNext', 'serverDefaultSkipIntros']) assert.ok(settingsHtml.includes(`id="${id}"`), id);
	assert.ok(settingsHtml.includes('/playback-defaults-settings.js'), 'admin-only defaults control uses its own script');
	for (const page of [indexHtml, discoverHtml, searchHtml]) {
		assert.ok(page.includes('/navigation.js'), 'shared topbar navigation is loaded');
		assert.ok(page.includes('account-actions'), 'the viewer link has a topbar account slot');
	}
	assert.ok(appSource.includes("state.playing?.Type==='Episode' && !state.live"), 'intro skipping still excludes live and 24/7');
});

function fakeNode(properties = {}) {
	const node = {
		id: '', href: '', textContent: '', className: '', hidden: false, children: [], attributes: {}, parent: null, tagName: 'a',
		classList: { add() {}, remove() {}, toggle() {} },
		setAttribute(name, value) { this.attributes[name] = String(value); },
		getAttribute(name) { return this.attributes[name] ?? null; },
		removeAttribute(name) { delete this.attributes[name]; },
		addEventListener() {},
		append(...items) {
			for (const item of items) {
				if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item);
				const index = this.children.indexOf(item);
				if (index >= 0) this.children.splice(index, 1);
				item.parent = this;
				this.children.push(item);
			}
		},
		remove() { if (this.parent) { this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; } },
		appendChild(item) { this.append(item); return item; },
		querySelector(selector) {
			if (selector === '[data-library="home"]') return this.children.find(child => child.attributes['data-library'] === 'home') || null;
			return null;
		},
		querySelectorAll(selector) {
			if (selector === 'a.nav-item') return this.children.filter(child => child.className.split(/\s+/).includes('nav-item'));
			if (selector === '[data-watching-settings]') return this.children.filter(child => 'data-watching-settings' in child.attributes);
			return [];
		},
		contains() { return false; },
		...properties
	};
	return node;
}

test('the assistant launcher follows the server on/off state for viewers and admins', async () => {
	const style = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
	assert.match(navigationSource, /link\.hidden = state\.enabled !== true/);
	assert.equal(navigationSource.includes("state.role === 'admin' && state.enabled === true"), false, 'the launcher is not admin-only');
	assert.match(navigationSource, /aria-label', 'Ask Tellybox'/);
	assert.match(navigationSource, /createElement\('button'\)/, 'the launcher still opens the popup first');
	assert.match(navigationSource, /location\.href = '\/agent'/, '/agent stays the fallback route for every role');
	assert.match(style, /\.agent-launcher/);
	assert.match(style, /width: 48px/);
	assert.match(style, /env\(safe-area-inset-bottom/);
	assert.match(style, /:focus-visible/);

	async function run(pathname, state) {
		const body = fakeNode({ tagName: 'body' });
		const settings = fakeNode({ id: 'remoteSettings', hidden: true });
		const nav = fakeNode({ tagName: 'nav', children: [] });
		const account = fakeNode({ children: [] });
		const header = fakeNode();
		const toggle = fakeNode();
		const panel = fakeNode({
			children: [nav, account],
			querySelector(selector) { return selector === 'nav' ? nav : selector === '.account-actions' ? account : null; }
		});
		const document = {
			body,
			activeElement: null,
			querySelector: selector => selector === '.topbar' ? header
				: selector === '#menuToggle' ? toggle
					: selector === '#siteNavigation' ? panel
						: selector === '#remoteSettings' ? settings
							: selector === '.agent-launcher' ? body.children.find(child => child.className === 'agent-launcher') || null
								: null,
			createElement: () => fakeNode(),
			createElementNS: () => fakeNode(),
			createComment: () => fakeNode(),
			addEventListener() {}
		};
		const context = vm.createContext({
			document, location: { pathname, search: '' }, URLSearchParams,
			matchMedia: () => ({ matches: false, addEventListener() {} }),
			fetch: async url => ({
				ok: true,
				json: async () => String(url).includes('/api/agent/state') ? state : { local: true, home: false, authenticated: true }
			})
		});
		vm.runInContext(navigationSource, context);
		await new Promise(resolve => setImmediate(resolve));
		return body.children.find(child => child.className === 'agent-launcher') || null;
	}

	const admin = await run('/', { role: 'admin', enabled: true });
	assert.ok(admin);
	assert.equal(admin.hidden, false);
	assert.equal(admin.href, '', 'the launcher opens the popup, not /agent');
	assert.equal(admin.attributes['aria-label'], 'Ask Tellybox');

	const viewer = await run('/', { role: 'viewer', enabled: true });
	assert.ok(viewer, 'an approved viewer gets the launcher');
	assert.equal(viewer.hidden, false, 'an enabled assistant is offered to viewers too');
	assert.equal(viewer.href, '', 'a viewer opens the same popup; /agent is the fallback');
	assert.equal(viewer.attributes['aria-label'], 'Ask Tellybox');

	assert.equal((await run('/', { role: 'viewer', enabled: false })).hidden, true, 'a switched-off assistant hides the viewer launcher');
	assert.equal((await run('/', { role: 'viewer', enabled: false, killSwitch: true })).hidden, true, 'the kill switch hides the viewer launcher');
	assert.equal((await run('/', { role: 'admin', enabled: false })).hidden, true);
	assert.equal((await run('/', { role: 'admin', enabled: false, killSwitch: true })).hidden, true, 'the kill switch hides the admin launcher');
	assert.equal((await run('/', { role: 'viewer' })).hidden, true, 'a missing enabled flag fails closed');
	assert.equal((await run('/', null)).hidden, true, 'a failed state read leaves the launcher hidden');

	assert.equal(await run('/agent', { role: 'viewer', enabled: true }), null);
	assert.equal(await run('/agent', { role: 'admin', enabled: true }), null);
	assert.equal(await run('/login', { role: 'viewer', enabled: true }), null);
	assert.equal(await run('/share/abc', { role: 'viewer', enabled: true }), null);
	assert.equal(await run('/share-player.html', { role: 'viewer', enabled: true }), null);
});

test('the shared topbar is one canonical line and includes the 132 Activity entry', async () => {
	let access = { local: false, home: false, authenticated: true };
	const settings = fakeNode({ id: 'remoteSettings', hidden: true });
	const account = fakeNode({ children: [] });
	const nav = fakeNode({ tagName: 'nav', children: [] });
	const header = fakeNode();
	const toggle = fakeNode();
	const panel = fakeNode({
		children: [nav, account],
		querySelector(selector) { return selector === 'nav' ? nav : selector === '.account-actions' ? account : null; }
	});
	const document = {
		activeElement: null,
		querySelector: selector => selector === '.topbar' ? header : selector === '#menuToggle' ? toggle : selector === '#siteNavigation' ? panel : selector === '#remoteSettings' ? settings : null,
		createElement: () => fakeNode(),
		createComment: () => fakeNode(),
		addEventListener() {}
	};
	const context = vm.createContext({
		document, location: { pathname: '/', search: '' }, URLSearchParams,
		matchMedia: () => ({ matches: false, addEventListener() {} }),
		fetch: async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(access)) })
	});
	vm.runInContext(navigationSource, context);
	await new Promise(resolve => setImmediate(resolve));
	const hrefs = nav.children.map(node => node.href);
	assert.deepEqual(hrefs, ['/', '/discover', '/coming-soon', '/?view=movies', '/?view=tvshows', '/?view=livetv', '/?view=nonstop', '/?view=recordings', '/search', '/activity']);
	assert.equal(nav.children.filter(node => 'data-watching-settings' in node.attributes).length, 0, 'Watching settings moved into Settings');
	assert.equal(account.children.length, 0, 'Activity is not a topbar account action');
	assert.equal(settings.hidden, false);
	assert.equal(settings.textContent, 'Settings');
	assert.equal(settings.href, '/preferences.html', 'a remote viewer reaches viewer preferences, never admin settings');
	assert.equal(nav.children.find(node => node.href === '/coming-soon').className, 'nav-item nav-coming');
	access = { local: true, home: false, authenticated: true };
	vm.runInContext(navigationSource, context);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(settings.href, '/settings', 'a local viewer reaches the full Settings page');
});
