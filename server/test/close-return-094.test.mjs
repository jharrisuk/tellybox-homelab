import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const app = read('app.js');
const search = read('search.js');
const discover = read('discover.js');

// The list-origin validation and close path live between the shared marker key
// declaration and the player wiring.
const closeStart = app.indexOf("const listOriginKey = 'tellybox-list-origin';");
assert.ok(closeStart >= 0, 'app.js declares the list-origin key');
const closeEnd = app.indexOf("$('#closePlayer')", closeStart);
assert.ok(closeEnd > closeStart, 'closeDetails is declared before the player wiring');
const closeBlock = app.slice(closeStart, closeEnd);

test('app.js has one closeDetails used by the Close button and the details cancel event', () => {
	assert.equal((app.match(/function closeDetails\(/g) || []).length, 1, 'exactly one closeDetails definition');
	assert.match(app, /\$\('#closeDetails'\)\.onclick = closeDetails;/, 'the Close button calls closeDetails');
	assert.match(app, /details\?\.addEventListener\) details\.addEventListener\('cancel', event => \{ event\.preventDefault\(\); closeDetails\(\); \}\);/, 'the details dialog cancel path calls the same handler');
	assert.match(app, /player\.addEventListener\('cancel', event => \{ event\.preventDefault\(\); closePlayer\(\); \}\);/, 'the player cancel handler is untouched');
});

test('closeDetails validates the list-origin marker and falls back to a same-origin list URL', () => {
	assert.match(app, /const listOriginKey = 'tellybox-list-origin';/, 'the shared marker key is named once');
	assert.match(closeBlock, /sessionStorage\.getItem\(listOriginKey\)/, 'the marker is read');
	assert.match(closeBlock, /sessionStorage\.removeItem\(listOriginKey\)/, 'the marker is one-shot and removed before navigating');
	assert.match(closeBlock, /marker\.from !== from/, 'the marker from must match the URL');
	assert.match(closeBlock, /marker\.path !== '\/' \+ from/, 'the marker path must match the list page');
	assert.match(closeBlock, /Number\.isFinite\(marker\.expiresAt\)/, 'the marker expiry is validated');
	assert.match(closeBlock, /Date\.now\(\) > marker\.expiresAt/, 'a stale marker is rejected');
	assert.match(closeBlock, /if \(takeListOrigin\(from\) && history\.length > 1\)/, 'history is walked only with a proven marker');
	assert.match(closeBlock, /armListHandoff\('\/' \+ from\);/, 'the list handoff is still armed for the return');
	assert.match(closeBlock, /location\.assign\('\/' \+ from\);/, 'a copied link uses a same-origin fallback');
});

test('search.js and discover.js set the list-origin marker with path, from and expiresAt on the click path', () => {
	for (const [name, source, path, from] of [
		['search.js', search, '/search', 'search'],
		['discover.js', discover, '/discover', 'discover'],
	]) {
		assert.match(source, /const listOriginKey ?= ?'tellybox-list-origin';/, name + ' uses the shared marker key');
		assert.match(source, /5 ?\* ?60 ?\* ?1000/, name + ' keeps the five-minute TTL');
		const shape = new RegExp(
			"const marker\\s*=\\s*\\{\\s*path:\\s*'" + path + "'\\s*,\\s*from:\\s*'" + from +
			"'\\s*,\\s*at:\\s*Date\\.now\\(\\)\\s*,\\s*expiresAt:\\s*Date\\.now\\(\\)\\s*\\+\\s*handoffTtl\\s*\\}\\s*;"
		);
		assert.match(source, shape, name + ' stores path/from/at/expiresAt only');
		assert.match(source, /raw\.length ?[><]=? ?512/, name + ' bounds the marker size');
		assert.match(source, /sessionStorage\.setItem\(listOriginKey, ?raw\)/, name + ' writes the marker');
	}
	assert.match(search, /if\(!discovery\)link\.addEventListener\('click',\(\)=>\{saveHandoffState\(\);armListOrigin\(\);\}\);/, 'search arms on the result-card click');
	assert.match(discover, /link\.addEventListener\('click', \(\) => \{ saveHandoffState\(\); armListOrigin\(\); \}\);/, 'discover arms on the home link click');
	assert.match(discover, /open\.addEventListener\('click', \(\) => \{ saveHandoffState\(\); armListOrigin\(\); \}\);/, 'discover arms on the episode link click');
	assert.doesNotMatch(search, /\narmListOrigin\(\);\n/, 'search does not arm on page load');
	assert.doesNotMatch(discover, /\narmListOrigin\(\);\n/, 'discover does not arm on page load');
});

test('history is only walked behind the list-origin guard, never on history.length alone', () => {
	const backAt = closeBlock.indexOf('history.back();');
	assert.ok(backAt > 0, 'closeDetails can walk back on a proven return');
	const guardStart = closeBlock.lastIndexOf('if (', backAt);
	const guard = closeBlock.slice(guardStart, closeBlock.indexOf('{', guardStart));
	assert.match(guard, /takeListOrigin\(from\)/, 'the marker is checked in the same guard');
	assert.match(guard, /history\.length > 1/, 'the history length is checked in the same guard');
	assert.ok(closeBlock.indexOf('takeListOrigin(from)') < backAt, 'the marker is read before history.back()');
	assert.equal((closeBlock.match(/history\.back\(\);/g) || []).length, 1, 'closeDetails has one guarded history.back()');
	assert.ok(closeBlock.indexOf('location.assign(') > backAt, 'the fallback follows the guarded back');
	assert.doesNotMatch(app, /if \(history\.length > 1\)[^{]*\{\s*history\.back\(\)/, 'length alone never walks history');
	assert.doesNotMatch(app, /\(from === 'search' \|\| from === 'discover'\) && history\.length > 1\)/, 'the old length-only return is gone');
});
