import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const navigation = read('navigation.js');
const popup = read('agent-popup.js');
const chat = read('agent-chat.js');
const css = read('agent.css');
const gateway = readFileSync(new URL('../agent-gateway.mjs', import.meta.url), 'utf8');

test('the launcher opens the popup lazily and keeps /agent as the fallback', () => {
	assert.doesNotMatch(navigation, /link\.href = '\/agent'/);
	assert.match(navigation, /createElement\('button'\)/);
	assert.match(navigation, /TellyboxPopup\.open\(button\)/);
	assert.match(navigation, /agent-popup\.js/);
	assert.match(navigation, /agent-markdown\.js/);
	assert.match(navigation, /agent-chat\.js/);
	assert.match(navigation, /location\.href = '\/agent'/, 'a load failure still lands on the full page');
});

test('the popup renders chat, history and a read-only transcript', () => {
	for (const endpoint of ['/api/agent/history', '/api/agent/transcript?session=', '/api/agent/new']) {
		assert.ok(popup.includes(endpoint), endpoint);
	}
	assert.match(popup, /TellyboxChat\.create\(/);
	assert.match(popup, /event\.key === 'Escape'/);
	assert.match(popup, /event\.key !== 'Tab'/);
	assert.match(popup, /renderMarkdown/);
	assert.match(popup, /chat\.reset\(\)/);
	assert.match(css, /\.agent-popup\s*\{/);
	assert.match(css, /@media \(max-width: 640px\)/);
});

test('the shared chat engine keeps the welcome restore and a generation guard', () => {
	assert.match(chat, /log\.innerHTML = welcome/);
	assert.match(chat, /empty = log\.querySelector\('\.agent-empty'\)/);
	assert.match(chat, /generation \+= 1/);
});

test('the gateway exposes owner-scoped history, new and transcript routes', () => {
	assert.match(gateway, /app\.get\('\/api\/agent\/history'/);
	assert.match(gateway, /app\.post\('\/api\/agent\/new'/);
	assert.match(gateway, /app\.get\('\/api\/agent\/transcript'/);
	assert.match(gateway, /function ownsSession/);
	assert.match(gateway, /sameOrigin\(req\)/);
});

test('the popup links to the full page and does not preload history', () => {
	assert.match(popup, /full\.href = '\/agent'/);
	const showBody = popup.slice(popup.indexOf('function show()'), popup.indexOf('function hide()'));
	assert.equal(showBody.includes('/api/agent/history'), false, 'history loads only when the History button is used');
	assert.match(showBody, /chat\.boot\(\)/);
});

test('the popup is a true modal that locks and restores only its background', () => {
	assert.match(popup, /panel\.setAttribute\('aria-modal', 'true'\)/);
	assert.doesNotMatch(popup, /aria-modal', 'false'/);
	assert.match(popup, /'inert' in HTMLElement\.prototype/);
	assert.match(popup, /\[\.\.\.document\.body\.children\]/);
	assert.match(popup, /if \(node === panel\) continue/);
	assert.match(popup, /node\.inert \|\| node\.hasAttribute\('aria-hidden'\)/, 'already owned background state is left alone');
	assert.match(popup, /node\.inert = true/);
	assert.match(popup, /node\.setAttribute\('aria-hidden', 'true'\)/);
	assert.match(popup, /backgroundNodes\.push\(node\)/, 'only changed elements are remembered');
	assert.match(popup, /node\.inert = false/);
	assert.match(popup, /node\.removeAttribute\('aria-hidden'\)/);

	const showBody = popup.slice(popup.indexOf('function show()'), popup.indexOf('function hide()'));
	assert.match(showBody, /lockBackground\(\)/);
	assert.doesNotMatch(showBody, /unlockBackground\(\)/);
	const hideBody = popup.slice(popup.indexOf('function hide()'), popup.indexOf('window.TellyboxPopup', popup.indexOf('function hide()')));
	assert.match(hideBody, /unlockBackground\(\)/, 'closing restores the background');
	assert.match(hideBody, /lastFocus\.focus\(\)/, 'closing still restores focus');
});

test('the popup and navigation cache-busters move together', () => {
	const version = popup.match(/const VERSION = '([^']+)'/)?.[1];
	const popupVersion = navigation.match(/const POPUP_VERSION = '([^']+)'/)?.[1];
	assert.equal(version, '20261130a');
	assert.equal(popupVersion, version);
});

test('popup header controls keep 40px targets and wrap on narrow screens', () => {
	assert.match(css, /\.agent-popup-head\s*\{[^}]*flex-wrap:\s*wrap/, 'the head can wrap');
	assert.match(css, /\.agent-popup-title\s*\{[^}]*min-width:\s*0/, 'the title can shrink');

	const toolRule = css.match(/\.agent-popup-tool\s*\{[^}]*\}/)?.[0] || '';
	assert.match(toolRule, /min-width:\s*40px/);
	assert.match(toolRule, /min-height:\s*40px/);
	assert.ok(Number((toolRule.match(/font-size:\s*(\d+)px/) || [])[1]) >= 12, 'tool text is at least 12px');

	const closeRule = css.match(/\.agent-popup-close\s*\{[^}]*\}/)?.[0] || '';
	assert.match(closeRule, /min-width:\s*40px/);
	assert.match(closeRule, /min-height:\s*40px/);
	assert.ok(Number((closeRule.match(/font-size:\s*(\d+)px/) || [])[1]) >= 12, 'close text is at least 12px');
});
