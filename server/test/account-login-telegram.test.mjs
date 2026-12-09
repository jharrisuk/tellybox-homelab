import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('the login page defaults to email and offers Telegram as a segmented method', () => {
	const html = readFileSync(new URL('../public/login.html', import.meta.url), 'utf8');
	assert.match(html, /id="emailLogin"/);
	assert.match(html, /id="emailCode"/);
	assert.match(html, /<form id="telegramLogin" hidden>/);
	assert.match(html, /<form id="telegramCode" hidden>/);
	assert.ok(!html.includes('id="useEmailInstead"'), 'the quiet Email instead button is gone');
	assert.ok(html.includes('role="radiogroup"'), 'the method selector is a radiogroup');
	assert.match(html, /id="methodEmail"[^>]*role="radio"[^>]*aria-checked="true"[^>]*tabindex="0"/, 'Email is the selected segment');
	assert.match(html, /id="methodTelegram"[^>]*role="radio"[^>]*aria-checked="false"[^>]*tabindex="-1"/, 'Telegram is the unselected segment');
	assert.ok(html.indexOf('id="methodEmail"') < html.indexOf('id="methodTelegram"'), 'Email is listed first');
	assert.ok(html.includes('pattern="@?[A-Za-z0-9_]{5,32}"'));
	assert.ok(html.includes('Enter the shared remote access password'), 'the shared password form remains');
	const source = readFileSync(new URL('../public/auth.js', import.meta.url), 'utf8');
	assert.ok(source.includes('function setupEmailLogin('));
	assert.ok(source.includes('function setupTelegramLogin('));
	assert.ok(source.includes('function setupLoginMethods('));
	assert.ok(source.includes("if (loginForm && status.email && status.telegram) setupLoginMethods(status);"));
	assert.ok(source.includes("else if (loginForm && status.telegram) setupTelegramLogin(status);"));
	assert.ok(source.includes("else if (loginForm && status.email) setupEmailLogin();"));
	assert.ok(source.includes("select('email', false)"), 'the both-methods page opens on email without taking focus');
	assert.ok(!source.includes('useEmailInstead'), 'the old toggle is gone from the client');
	assert.ok(source.includes("status.telegram ? 'Telegram sign-in is active."));
	assert.ok(source.includes('/api/auth/telegram/code'));
	assert.ok(source.includes('/api/auth/email/verify'));
	assert.ok(source.includes('If that username is linked'));
	assert.ok(!source.includes('Telegram sign-in is not available yet'), 'the placeholder path is gone');
});

test('the Telegram setup degrades to nothing when the page has no form', () => {
	const source = readFileSync(new URL('../public/auth.js', import.meta.url), 'utf8');
	const start = source.indexOf('function setupTelegramLogin(');
	const end = source.indexOf('\n}\n\nfunction setupEmailLogin', start) + 2;
	const context = vm.createContext({ document: { querySelector: () => null }, authMessage: { textContent: '' } });
	vm.runInContext(source.slice(start, end) + ';setupTelegramLogin({ telegram: true });', context);
});

test('People & access has link, code, countdown and unlink controls', () => {
	const source = readFileSync(new URL('../public/people-directory.js', import.meta.url), 'utf8');
	for (const marker of ['addTelegramLinkControl', "action: 'telegram-link'", "action: 'telegram-unlink'", 'telegramLinkPending', 'account-telegram-code', 'telegramLinkCode', 'tabindex', 'aria-label', 'Link Telegram', 'Unlink Telegram', 'One-time code', 'Copy code', 'Check now', 'Expires in', 'works once', 'Waiting for @', 'aria-live', 'Tap Open Telegram and press Start', 'You started linking earlier. Tap Link Telegram for a new code.', 'Tap Link Telegram for a new code.']) {
		assert.ok(source.includes(marker), marker);
	}
	assert.ok(!source.includes('keep this dialog open'), 'the backwards waiting copy is gone');
	assert.ok(!source.includes('Send this code to @'), 'the instruction no longer asks for a bare code message');
	assert.ok(!source.includes('· single use'), 'the countdown uses the owner copy');
	assert.ok(!source.includes('Waiting for the code in Telegram'), 'the backwards waiting copy is gone');
	assert.ok(!source.includes('Telegram sign-in is not enabled yet; email is the recovery channel'), 'the old placeholder copy is gone');
});

test('the Telegram card styles the code chip and its mobile layout', () => {
	const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
	for (const marker of ['.account-telegram-card', '.telegram-code-row', '.telegram-code-value', '.telegram-copy', '.telegram-status', 'ui-monospace', 'user-select:all', '.telegram-status[data-tone="ok"]', '#c7ed89']) {
		assert.ok(css.includes(marker), marker);
	}
	assert.match(css, /@media\(max-width:480px\)[\s\S]*\.telegram-code-value/, 'the code stays readable on narrow screens');
});
