import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../homelab/public/', import.meta.url);
const html = readFileSync(new URL('index.html', root), 'utf8');
const css = readFileSync(new URL('setup.css', root), 'utf8');
const script = readFileSync(new URL('setup.js', root), 'utf8');

function optionalGroupMarkup() {
	const start = html.indexOf('<div id="optionalGroups">');
	assert.ok(start > 0, 'optionalGroups container exists');
	// Walk div tags until the container's own closing tag. Slicing to
	// </section> would still contain rows that had been moved back out.
	const tag = /<\/?div\b[^>]*>/g;
	tag.lastIndex = start;
	let depth = 0;
	let match;
	while ((match = tag.exec(html))) {
		depth += match[0].startsWith('</') ? -1 : 1;
		if (depth === 0) return html.slice(start, match.index + match[0].length);
	}
	assert.fail('optionalGroups container is not closed');
}

test('every optional add-on row sits in the same grid container', () => {
	const markup = optionalGroupMarkup();
	for (const id of ['qbittorrentPanel', 'homeAssistantPanel', 'agentPanel']) {
		assert.ok(markup.includes('id="' + id + '"'), id + ' is inside #optionalGroups');
	}
	// The generated list is a child of the container, not a sibling of the rows.
	assert.ok(markup.indexOf('id="optionalGroups"') < markup.indexOf('id="qbittorrentPanel"'));
});

test('the optional grid gives the generated and hand-written rows one gap', () => {
	assert.match(css, /#optionalGroups \{ display: grid; gap: 8px; \}/);
	assert.match(css, /#optionalGroups > \.integration-list \{ display: contents; \}/);
	assert.match(css, /\.optional-addons \.service-row \{ margin: 0; \}/);
	assert.doesNotMatch(css, /\.optional-addons > \.service-row \+ \.service-row/);
});

test('setup.js keeps the hand-written rows and inserts the generated list first', () => {
	assert.match(script, /optional\.querySelector\(':scope > \.integration-list'\)\?\.remove\(\)/);
	assert.match(script, /if \(section\.destination === 'optionalGroups'\) host\.insertBefore\(list, host\.firstChild\)/);
	assert.doesNotMatch(script, /\$\('#optionalGroups'\)\.replaceChildren\(\)/);
});

test('the stylesheet and setup script share one cache-busting version', () => {
	const cssVersion = /\/setup\.css\?v=([\w-]+)/.exec(html)?.[1];
	const jsVersion = /\/setup\.js\?v=([\w-]+)/.exec(html)?.[1];
	assert.ok(cssVersion, 'setup.css has a version');
	assert.equal(jsVersion, cssVersion, 'setup.js shares the stylesheet version');
	assert.ok(cssVersion >= '20261128b', 'the add-on spacing change bumps the cache key');
});
