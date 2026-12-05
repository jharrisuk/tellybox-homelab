/* Release 094: deferred Home data must not move shelves under the viewer.
 *
 * Continue and the liked-series episode rail both arrive after the first paint.
 * The feed now reserves their slots with skeleton rails, replaces a skeleton in
 * place when the real row lands, and removes it in one repaint when the rail
 * settles empty. These checks exercise the real ordering and skeleton builders
 * with a tiny DOM shim, plus the existing focus/scroll guards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const appJs = readFileSync(fileURLToPath(new URL('../public/app.js', import.meta.url)), 'utf8');

function section(startMarker, endMarker) {
	const start = appJs.indexOf(startMarker);
	assert.notEqual(start, -1, 'missing marker: ' + startMarker);
	const end = appJs.indexOf(endMarker, start);
	assert.notEqual(end, -1, 'missing end marker: ' + endMarker);
	return appJs.slice(start, end);
}

const orderSource = section('const homeRowOrder = ', 'const homeRowAllowed = ');
const homeRowOrder = new Function(orderSource + '\nreturn homeRowOrder;')();
const homeRowAllowed = new Set(Object.keys(homeRowOrder));

const orderedSource = section('function orderedHomeRows(data) {', '// Swap only the Home card images');
const wrapperSource = section('// Kept as the feed\'s single entry point', 'async function loadLikedEpisodes() {');

function orderedHomeRowsWith(episodeRows) {
	const factory = new Function('homeRowOrder', 'homeRowAllowed', 'newEpisodesRowData',
		orderedSource + '\nreturn orderedHomeRows;');
	return factory(homeRowOrder, homeRowAllowed, () => episodeRows);
}

function item(id, name) {
	return { Id: id, Name: name };
}

test('the derived episode slot is a skeleton only while the liked lookup is pending', () => {
	const factory = new Function('homeEpisodeRowsData', 'likedSeriesIds', 'likedEpisodesState',
		wrapperSource + '\nreturn newEpisodesRowData;');
	const pending = factory(() => [], () => new Set(['show']), { loaded: false });
	assert.deepEqual(pending().map(row => row.id), ['next-up']);
	assert.equal(pending()[0].skeleton, true);
	assert.equal(pending()[0].title, 'Next up');

	const settledEmpty = factory(() => [], () => new Set(['show']), { loaded: true });
	assert.deepEqual(settledEmpty(), [], 'a settled empty/failed rail removes its skeleton');

	const settled = factory(() => [{ id: 'new-episodes', items: [item('e1', 'Episode')] }],
		() => new Set(['show']), { loaded: true });
	assert.deepEqual(settled().map(row => row.id), ['new-episodes'], 'real rows replace the skeleton');
});

test('Continue reserves slot 0 and the episode skeleton reserves slot 1 until settle', () => {
	const data = {
		continuePending: true,
		rows: [
			{ id: 'for-you', title: 'For you', items: [item('f1', 'A film')] },
			{ id: 'new', title: 'Recently added', items: [item('n1', 'Another film')] },
		],
	};
	const rows = orderedHomeRowsWith([])(data);
	assert.deepEqual(rows.map(row => row.id), ['continue', 'for-you', 'new']);
	assert.equal(rows[0].skeleton, true);
	assert.equal(rows[0].title, 'Continue watching');

	const withEpisodeSkeleton = orderedHomeRowsWith([
		{ id: 'next-up', skeleton: true, title: 'Next up', note: 'Where you left off in your shows' },
	])(data);
	assert.deepEqual(withEpisodeSkeleton.map(row => row.id), ['continue', 'next-up', 'for-you', 'new']);
	assert.equal(withEpisodeSkeleton[0].skeleton, true);
	assert.equal(withEpisodeSkeleton[1].skeleton, true);
});

test('settled rails replace their skeletons in place and failures collapse once', () => {
	const real = {
		continuePending: false,
		rows: [
			{ id: 'continue', title: 'Continue watching', items: [item('c1', 'Resume me')] },
			{ id: 'for-you', title: 'For you', items: [item('f1', 'A film')] },
			{ id: 'new', title: 'Recently added', items: [item('n1', 'Another film')] },
		],
	};
	const settled = orderedHomeRowsWith([{ id: 'next-up', items: [item('e1', 'Episode')] }])(real);
	assert.deepEqual(settled.map(row => row.id), ['continue', 'next-up', 'for-you', 'new']);
	assert.equal(settled.some(row => row.skeleton), false, 'both skeletons are gone');
	assert.equal(settled[0].items[0].Id, 'c1', 'the real Continue row is in slot 0');

	const failed = orderedHomeRowsWith([])({
		continuePending: false,
		rows: [
			{ id: 'for-you', title: 'For you', items: [item('f1', 'A film')] },
			{ id: 'new', title: 'Recently added', items: [item('n1', 'Another film')] },
		],
	});
	assert.deepEqual(failed.map(row => row.id), ['for-you', 'new'], 'empty rails leave no skeleton behind');
	assert.equal(failed.some(row => row.skeleton), false);
});

class FakeNode {
	constructor(tag) {
		this.tagName = tag;
		this.className = '';
		this.children = [];
		this.attributes = {};
		this.textContent = '';
	}
	append(...nodes) {
		for (const node of nodes) this.children.push(typeof node === 'string' ? { text: node } : node);
	}
	setAttribute(name, value) { this.attributes[name] = String(value); }
}

function skeletonBuilder() {
	const elementSource = section('function element(tag, className, text) {', 'async function api(');
	const skeletonSource = section('function homeSkeletonSection(row) {', 'function renderHomeSkeleton() {');
	const factory = new Function('document', elementSource + skeletonSource + '\nreturn homeSkeletonSection;');
	return factory({ createElement: tag => new FakeNode(tag) });
}

test('skeleton rails reuse the Home geometry and match the real card heights', () => {
	const build = skeletonBuilder();
	const resume = build({ id: 'continue', title: 'Continue watching', note: 'Right where you left off' });
	assert.match(resume.className, /home-row--skeleton/);
	assert.match(resume.className, /home-row--continue/);
	assert.equal(resume.children[1].children.length, 3);
	assert.match(resume.children[1].children[0].className, /continue-card--skeleton/);
	assert.equal(resume.children[1].children[0].attributes['aria-hidden'], 'true');

	const episodes = build({ id: 'next-up', title: 'Next up', note: 'Where you left off in your shows' });
	assert.match(episodes.className, /home-row--skeleton/);
	assert.match(episodes.className, /home-row--next-up/);
	assert.equal(episodes.children[1].children.length, 6);
	const tile = episodes.children[1].children[0];
	assert.match(tile.className, /home-tile/);
	assert.match(tile.children[0].className, /card/);
	assert.match(tile.children[0].children[0].className, /poster/, 'poster geometry matches portrait episode cards');
	assert.equal(tile.attributes['aria-hidden'], 'true');
});

test('the focus guard and scroll anchor still own every Home rebuild', () => {
	const render = section('function renderHomeFeed() {', 'function isHomeView() {');
	assert.match(render, /if \(active && rows\.contains\(active\) && !focusInError\) \{ homeFeedState\.deferred = true; return; \}/);
	assert.match(render, /preserveScrollAnchor\(/);
	assert.match(render, /rows\.replaceChildren\(\.\.\.orderedHomeRows\(data\)\.map\(homeRowSection\)\)/);
	assert.doesNotMatch(render, /fetch\(|api\(/, 'rebuild stays synchronous');
});

test('the row renderer sends skeletons to the skeleton builder and Next up to the episode tile', () => {
	const rowSection = section('function homeRowSection(row) {', 'function renderHomeFeed() {');
	assert.match(rowSection, /if \(row\?\.skeleton\) return homeSkeletonSection\(row\);/);
	assert.match(rowSection, /home-row--' \+ safeId/);

	const loadContinue = section('async function loadHomeContinue(generation, context, payload) {', '// Continue watching uses a dedicated landscape resume card.');
	assert.match(loadContinue, /homeFeedState\.data\.continuePending = false;/);
	assert.match(loadContinue, /if \(isHomeView\(\)\) renderHomeFeed\(\);/,
		'a failed Continue settles the skeleton instead of pulsing forever');
	assert.match(loadContinue, /data\.continuePending = false;/);
});
