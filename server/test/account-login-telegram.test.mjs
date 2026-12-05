import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('the login page keeps email sign-in and only reveals Telegram when enabled', () => {
	const html = readFileSync(new URL('../public/login.html', import.meta.url), 'utf8');
	assert.match(html, /id="emailLogin"/);
	assert.match(html, /id="emailCode"/);
	assert.match(html, /<form id="telegramLogin" hidden>/);
	assert.ok(html.includes('Enter the shared remote access password'), 'the shared password form remains');
	const source = readFileSync(new URL('../public/auth.js', import.meta.url), 'utf8');
	assert.ok(source.includes('function setupEmailLogin()'));
	assert.ok(source.includes('if (loginForm && status.telegram) setupTelegramLogin();'));
	assert.ok(source.includes('Telegram sign-in is not available yet'));

	// Evaluating the Telegram setup alone proves it fails gracefully rather than
	// presenting a dead sign-in path.
	const start = source.indexOf('function setupTelegramLogin()');
	const end = source.indexOf('\n}', start) + 2;
	const form = { hidden: true, onsubmit: null };
	const message = { textContent: '' };
	const context = vm.createContext({ document: { querySelector: () => form }, authMessage: message });
	vm.runInContext(source.slice(start, end) + ';setupTelegramLogin();', context);
	assert.equal(form.hidden, false);
	form.onsubmit({ preventDefault() {} });
	assert.match(message.textContent, /not available yet/i);
});
