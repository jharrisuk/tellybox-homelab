import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { vodView } from '../vod-library.mjs';

const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

const episode = (name, extra = {}) => vodView({
	id: 11, name, season_number: 7, episode_number: 3,
	series: { id: 5, name: 'Inside The Circle' }, ...extra
}, 'Episode');

test('mangled provider episode names fall back to a readable episode', () => {
	assert.equal(episode('[][][]').Name, 'Episode 3');
	assert.equal(episode('Inside The Circle - [][][]').Name, 'Episode 3');
	assert.equal(episode(''), null, 'a completely empty name is still rejected');
});

test('real episode titles survive and a repeated show name is trimmed', () => {
	assert.equal(episode('The Heist').Name, 'The Heist');
	assert.equal(episode('Inside The Circle - The Heist').Name, 'The Heist');
	assert.equal(episode('Inside The Circle - [1080p][HEVC] The Heist').Name, 'The Heist');
	assert.equal(episode('Inside The Circle - S07E03 - The Heist').Name, 'The Heist');
	assert.equal(episode('S07E03 - The Heist').Name, 'The Heist');
	assert.equal(episode('Inside The Circle - [Part 1]').Name, '[Part 1]', 'meaningful brackets are kept');
	assert.equal(episode('Inside The Circle - [Director\'s Cut]').Name, '[Director\'s Cut]');
	assert.equal(episode('[][][]', { episode_number: 0 }).Name, 'Episode');
});

test('non-Latin episode titles are meaningful names', () => {
	assert.equal(episode('日本語のタイトル').Name, '日本語のタイトル');
	assert.equal(episode('é').Name, 'é');
});

test('quality decorations are stripped only at the edges of a title', () => {
	assert.equal(episode('The HD Experience').Name, 'The HD Experience');
	assert.equal(episode('Inside The Circle - The HD Experience').Name, 'The HD Experience');
	assert.equal(episode('The Heist HD').Name, 'The Heist');
	assert.equal(episode('HD The Heist').Name, 'The Heist');
	assert.equal(episode('[1080p] The Heist').Name, 'The Heist');
	assert.equal(episode('Show HD').Name, 'Show');
	assert.equal(episode('Show 1080p').Name, 'Show');
	assert.equal(episode('Show - 1080p').Name, 'Show');
	assert.equal(episode('Show [HD]').Name, 'Show');
	assert.equal(episode('Show - [1080p] WEB-DL').Name, 'Show');
});

test('the web search no longer offers an episodes section', () => {
	const html = read('search.html');
	const script = read('search.js');
	assert.equal(html.includes('episodesSection'), false);
	assert.equal(script.includes("'episodes'"), false, 'the search page never requests the episode scope');
	assert.match(script, /\['available','channels','more'\]/);
});

test('closing a title opened from search returns to the search page', () => {
	const app = read('app.js');
	assert.match(app, /from === 'search' \|\| from === 'discover'/);
	assert.match(app, /history\.back\(\)/);
});
