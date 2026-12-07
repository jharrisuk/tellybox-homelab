import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/login.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('../public/auth.js', import.meta.url), 'utf8');

const tick = () => new Promise(resolve => setImmediate(resolve));

test('the selector sits above the forms and only the Telegram panel carries the bot note', () => {
	const selector = html.indexOf('id="loginMethods"');
	assert.ok(selector > html.indexOf('id="authDescription"'), 'the selector follows the description');
	assert.ok(selector < html.indexOf('<form id="emailLogin"'), 'the selector precedes the email form');
	assert.ok(selector < html.indexOf('<form id="telegramLogin"'), 'the selector precedes the Telegram form');
	assert.ok(html.includes('id="loginMethods" role="radiogroup" aria-label="Sign-in method" hidden'), 'the selector starts hidden until status says both methods exist');

	const telegramForm = html.slice(html.indexOf('<form id="telegramLogin"'), html.indexOf('<form id="telegramCode"'));
	const emailForm = html.slice(html.indexOf('<form id="emailLogin"'), html.indexOf('<form id="emailCode"'));
	assert.match(telegramForm, /id="telegramBotNote"/, 'the bot note belongs to the Telegram panel');
	assert.ok(!emailForm.includes('telegramBotNote'), 'the bot note never appears in the email panel');
	assert.ok(html.includes('Stays signed in for 30 days. At home, no password is needed.'), 'the footer stays');
	assert.ok(!html.includes('id="useEmailInstead"'), 'the quiet Email instead button is gone');
});

test('the two panels use the agreed copy with three dots and no em dash', () => {
	assert.ok(source.includes(`"Enter your email address. We'll send a sign-in code."`), 'email copy');
	assert.ok(source.includes(`'Enter your Telegram username. If it is linked, we will send a sign-in code in Telegram.'`), 'Telegram copy');
	assert.ok(source.includes('Codes come from @'), 'the bot note names the login bot');
	for (const [name, text] of [['login.html', html], ['auth.js', source]]) {
		assert.ok(!text.includes('…'), name + ' uses three dots, never the ellipsis glyph');
		assert.ok(!text.includes('—'), name + ' has no em dash');
	}
});

test('the radio selector starts on email and switches panels, aria state and keyboard focus', () => {
	class Radio {
		constructor(id) { this.id = id; this.attributes = {}; this.tabIndex = 0; this.onclick = null; }
		setAttribute(name, value) { this.attributes[name] = String(value); }
		focus() { document.activeElement = this; }
	}
	const emailButton = new Radio('methodEmail');
	const telegramButton = new Radio('methodTelegram');
	const group = {
		hidden: true,
		onkeydown: null,
		querySelector: selector => selector === '#methodEmail' ? emailButton : telegramButton
	};
	const calls = [];
	const controller = name => ({
		show() { calls.push(name + ':show'); },
		hide() { calls.push(name + ':hide'); },
		reset() { calls.push(name + ':reset'); },
		focus() { calls.push(name + ':focus'); }
	});
	const email = controller('email'), telegram = controller('telegram');
	const document = {
		activeElement: emailButton,
		querySelector: selector => selector === '#loginMethods' ? group : undefined
	};
	const context = vm.createContext({
		document,
		authMessage: { textContent: 'stale' },
		setupEmailLogin: () => email,
		setupTelegramLogin: () => telegram
	});
	const start = source.indexOf('function setupLoginMethods(');
	const end = source.indexOf('\n}\n\n// Dedicated Telegram sign-in', start) + 2;
	vm.runInContext(source.slice(start, end) + ';setupLoginMethods({ email: true, telegram: true });', context);

	assert.equal(group.hidden, false);
	assert.deepEqual(calls.slice(0, 2), ['telegram:hide', 'email:show'], 'email is painted first');
	assert.equal(emailButton.attributes['aria-checked'], 'true');
	assert.equal(telegramButton.attributes['aria-checked'], 'false');
	assert.equal(emailButton.tabIndex, 0);
	assert.equal(telegramButton.tabIndex, -1);
	assert.equal(document.activeElement, emailButton, 'loading does not steal focus');
	assert.equal(context.authMessage.textContent, '');

	let prevented = 0;
	const beforeArrows = calls.length;
	emailButton.focus();
	group.onkeydown({ key: 'ArrowRight', preventDefault() { prevented++; } });
	assert.equal(prevented, 1);
	assert.equal(telegramButton.attributes['aria-checked'], 'true');
	assert.equal(emailButton.attributes['aria-checked'], 'false');
	assert.equal(document.activeElement, telegramButton, 'arrow keys move focus within the radiogroup');
	assert.deepEqual(calls.slice(beforeArrows), ['email:reset', 'email:hide', 'telegram:show'], 'arrow keys do not jump into the panel');
	group.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
	assert.equal(emailButton.attributes['aria-checked'], 'true');
	assert.equal(document.activeElement, emailButton);

	// Home and End jump to the ends of the group and keep focus on the radio.
	const beforeHomeEnd = calls.length;
	group.onkeydown({ key: 'End', preventDefault() {} });
	assert.equal(telegramButton.attributes['aria-checked'], 'true');
	assert.equal(emailButton.attributes['aria-checked'], 'false');
	assert.equal(document.activeElement, telegramButton, 'End selects and focuses the last radio');
	group.onkeydown({ key: 'Home', preventDefault() {} });
	assert.equal(emailButton.attributes['aria-checked'], 'true');
	assert.equal(document.activeElement, emailButton, 'Home selects and focuses the first radio');
	assert.ok(!calls.slice(beforeHomeEnd).includes('email:focus'), 'Home and End never jump into the panel');
	assert.ok(!calls.slice(beforeHomeEnd).includes('telegram:focus'), 'Home and End never jump into the panel');

	// Space and Enter are radio activation: they select but leave focus in the group.
	const beforeSpace = calls.length;
	telegramButton.focus();
	group.onkeydown({ key: ' ', preventDefault() { prevented++; } });
	assert.equal(prevented, 2, 'Space is claimed by the group');
	assert.equal(telegramButton.attributes['aria-checked'], 'true');
	assert.equal(document.activeElement, telegramButton, 'Space keeps focus on the radio');
	assert.deepEqual(calls.slice(beforeSpace), ['email:reset', 'email:hide', 'telegram:show'], 'keyboard activation never moves focus into the panel');

	// A keyboard-generated click (detail 0) must not take focus either.
	const beforeDetailZero = calls.length;
	emailButton.focus();
	emailButton.onclick({ detail: 0 });
	assert.equal(emailButton.attributes['aria-checked'], 'true');
	assert.equal(document.activeElement, emailButton, 'a detail-0 click leaves focus alone');
	assert.deepEqual(calls.slice(beforeDetailZero), ['telegram:reset', 'telegram:hide', 'email:show'], 'detail-0 click switches the panel without focusing it');

	// Only a pointer click moves focus into the selected panel's first field.
	const beforeClick = calls.length;
	telegramButton.onclick({ detail: 1 });
	assert.equal(emailButton.attributes['aria-checked'], 'false');
	assert.equal(telegramButton.attributes['aria-checked'], 'true');
	assert.deepEqual(calls.slice(beforeClick), ['email:reset', 'email:hide', 'telegram:show', 'telegram:focus']);
	assert.equal(telegramButton.tabIndex, 0);
	assert.equal(emailButton.tabIndex, -1);
});

// A small fake page for setupEmailLogin. Timers are recorded so a test can prove
// the 10 s approval poll is started once and stopped when the panel is left.
function emailPage(message) {
	const button = { disabled: false, textContent: 'Continue' };
	const emailInput = { value: '', focus() {} };
	const form = {
		hidden: false,
		elements: { email: emailInput, remember: { checked: true } },
		querySelector: () => button,
		reset() { emailInput.value = ''; },
		onsubmit: null
	};
	const codeButton = { disabled: false };
	const codeInput = { value: '', focus() {} };
	const code = {
		hidden: true,
		elements: { code: codeInput },
		querySelector: () => codeButton,
		reset() { codeInput.value = ''; },
		onsubmit: null
	};
	const pending = { hidden: true };
	const pendingEmail = { textContent: '', hidden: false };
	const checkButton = { disabled: false, onclick: null };
	const changeButton = { onclick: null }, anotherButton = { onclick: null };
	const heading = { textContent: '' }, description = { textContent: '' };
	const loginForm = { hidden: false };
	const nodes = {
		'#emailLogin': form, '#emailCode': code, '#approvalPending': pending, '#pendingEmail': pendingEmail,
		'#checkApproval': checkButton, '#changePendingEmail': changeButton, '#anotherCode': anotherButton,
		'.auth-card h1': heading, '.auth-description': description
	};
	return { button, emailInput, form, codeButton, codeInput, code, pending, pendingEmail, checkButton, heading, description, loginForm, message, nodes };
}

function timers() {
	const periods = new Map(), cleared = [];
	let nextId = 1;
	return {
		periods, cleared,
		setInterval(fn, ms) { const id = nextId++; periods.set(id, { fn, ms }); return id; },
		clearInterval(id) { if (periods.delete(id)) cleared.push(id); }
	};
}

function mountEmail(page, options) {
	const context = vm.createContext({
		document: { querySelector: selector => page.nodes[selector] },
		authMessage: page.message,
		loginForm: page.loginForm,
		location: { replace() { options.replaceCalls.push('/'); } },
		clearInterval: options.clock.clearInterval,
		setInterval: options.clock.setInterval,
		authRequest: options.handler
	});
	const start = source.indexOf('function setupEmailLogin(');
	const end = source.indexOf('\n}\n\nfunction addUploadPeriod', start) + 2;
	vm.runInContext(source.slice(start, end) + ';\nglobalThis.emailController = setupEmailLogin({ show: false });', context);
	return context.emailController;
}

test('the email panel checks on entry so a live pending approval shows without re-submitting', async () => {
	const message = { textContent: '' };
	const page = emailPage(message);
	const clock = timers();
	const calls = [], replaceCalls = [], state = { me: 'pending' };
	const controller = mountEmail(page, {
		clock, replaceCalls,
		handler: async url => {
			calls.push(url);
			if (url.endsWith('/me')) return { status: state.me };
			if (url.endsWith('/code')) return { status: 'pending' };
			return { status: 'approved' };
		}
	});
	assert.equal(calls.length, 0, 'a hidden controller does not check the status endpoint');
	assert.equal(page.pending.hidden, true);

	// Entry from the selector runs the same check the email-only page always did.
	controller.show();
	await tick();
	assert.equal(calls.at(-1), '/api/auth/email/me');
	assert.equal(page.pending.hidden, false, 'the pending card paints on first entry');
	assert.equal(page.form.hidden, true);
	assert.equal(page.code.hidden, true);
	assert.equal(page.heading.textContent, 'Waiting for approval');
	assert.equal(clock.periods.size, 1, 'the approval poll starts without a re-submit');
	assert.equal([...clock.periods.values()][0].ms, 10000);

	// The poll keeps one interval, never a second one per tick.
	await [...clock.periods.values()][0].fn();
	assert.equal(clock.periods.size, 1, 'polling does not stack intervals');

	// Leaving stops the poll; coming back re-arms it while still pending.
	controller.hide();
	assert.equal(clock.periods.size, 0, 'leaving the panel stops the poll');
	controller.show();
	await tick();
	assert.equal(clock.periods.size, 1, 'coming back re-arms the poll while still pending');

	// Approval lands on the next poll tick and redirects.
	state.me = 'approved';
	await [...clock.periods.values()][0].fn();
	assert.equal(replaceCalls.length, 1, 'an approved poll redirects to the collection');
	assert.equal(clock.periods.size, 0, 'approval ends the poll');
});

test('a pending email request then a switch to Telegram clears the poll and stops the status reads', async () => {
	const message = { textContent: '' };
	const page = emailPage(message);
	const clock = timers();
	const calls = [], replaceCalls = [];
	const controller = mountEmail(page, {
		clock, replaceCalls,
		handler: async url => {
			calls.push(url);
			if (url.endsWith('/me')) return { status: 'pending' };
			if (url.endsWith('/code')) return { status: 'pending' };
			return { status: 'approved' };
		}
	});
	controller.show();
	await tick();
	assert.equal(page.pending.hidden, false, 'the guest is already pending on entry');
	assert.equal(clock.periods.size, 1, 'the pending card polls');

	// select('telegram') resets then hides the email panel.
	const beforeLeave = calls.length;
	controller.reset();
	controller.hide();
	assert.equal(clock.periods.size, 0, 'reset and hide clear the 10 s poll');
	assert.ok(clock.cleared.length >= 1, 'clearInterval ran for the live poll');
	assert.equal(page.pending.hidden, true);

	await tick();
	assert.equal(calls.length, beforeLeave, 'no further /api/auth/email/me fires after the switch');
	assert.equal(calls.filter(url => url === '/api/auth/email/me').length, 1);
});

test('a stale email code response cannot reopen the code step after switching away and back', async () => {
	const message = { textContent: '' };
	const page = emailPage(message);
	const clock = timers();
	const calls = [];
	let resolveCode;
	const controller = mountEmail(page, {
		clock, replaceCalls: [],
		handler: url => {
			calls.push(url);
			if (url.endsWith('/me')) return Promise.resolve({ status: 'signed-out' });
			if (url.endsWith('/code')) return new Promise(resolve => { resolveCode = resolve; });
			return Promise.resolve({ status: 'approved' });
		}
	});
	controller.show();
	await tick();
	page.emailInput.value = 'guest@example.test';
	const submit = page.form.onsubmit({ preventDefault() {} });
	await tick();
	assert.equal(typeof resolveCode, 'function', 'the code request is in flight');

	// Leave for Telegram and come straight back before the request resolves.
	controller.reset();
	controller.hide();
	controller.show();
	resolveCode({ status: 'code-sent', challenge: 'stale-challenge' });
	await submit;

	assert.equal(page.code.hidden, true, 'the stale response does not reopen the code step');
	assert.equal(page.form.hidden, false, 'the email form stays as the fresh state');
	assert.equal(page.codeInput.value, '');
	assert.ok(!page.message.textContent.includes('eight-digit'), 'the stale success copy never lands');
});

test('a stale Telegram code response cannot reopen the code step after switching away and back', async () => {
	const message = { textContent: '' };
	const loginForm = { hidden: false };
	const button = { disabled: false, textContent: 'Continue with Telegram' };
	const username = { value: '@viewer_one', focus() {} };
	const form = {
		hidden: false,
		elements: { telegramUsername: username },
		querySelector: () => button,
		reset() { username.value = ''; },
		onsubmit: null
	};
	const codeButton = { disabled: false };
	const codeInput = { value: '', focus() {} };
	const code = {
		hidden: true,
		elements: { code: codeInput },
		querySelector: () => codeButton,
		reset() { codeInput.value = ''; },
		onsubmit: null
	};
	const heading = { textContent: '' }, description = { textContent: '' };
	const nodes = {
		'#telegramLogin': form, '#telegramCode': code, '#telegramBotNote': { textContent: '' },
		'#anotherTelegram': { onclick: null }, '.auth-card h1': heading, '.auth-description': description
	};
	let resolveCode;
	const context = vm.createContext({
		document: { querySelector: selector => nodes[selector] },
		authMessage: message,
		loginForm,
		location: { replace() {} },
		authRequest: url => new Promise(resolve => { if (url.endsWith('/verify')) return resolve({ status: 'approved' }); resolveCode = resolve; })
	});
	const start = source.indexOf('function setupTelegramLogin(');
	const end = source.indexOf('\n}\n\nfunction setupEmailLogin', start) + 2;
	vm.runInContext(source.slice(start, end) + ';\nglobalThis.telegramController = setupTelegramLogin({ telegram: true }, { show: false });', context);
	const controller = context.telegramController;

	controller.show();
	const submit = form.onsubmit({ preventDefault() {} });
	await tick();
	assert.equal(typeof resolveCode, 'function', 'the Telegram request is in flight');
	controller.reset();
	controller.hide();
	controller.show();
	resolveCode({ status: 'code-sent', challenge: 'stale-challenge' });
	await submit;

	assert.equal(code.hidden, true, 'the stale Telegram response does not reopen the code step');
	assert.equal(form.hidden, false, 'the Telegram form stays as the fresh state');
	assert.ok(!message.textContent.includes('on its way'), 'the stale success copy never lands');
});

test('a failed auth status fetch renders its message instead of a blank card', async () => {
	const message = { textContent: '' };
	const document = { querySelector: selector => selector === '#authMessage' ? message : null };
	const run = fetch => {
		const context = vm.createContext({ document, location: { replace() {} }, fetch, clearInterval() {}, setInterval() {} });
		vm.runInContext(source, context);
	};
	run(async () => ({ ok: false, json: async () => ({ error: 'Remote access is unavailable.' }) }));
	await tick();
	assert.equal(message.textContent, 'Remote access is unavailable.', 'the API error text reaches the status line');

	message.textContent = '';
	run(async () => { throw new Error('The network went away.'); });
	await tick();
	assert.equal(message.textContent, 'The network went away.', 'a network rejection reaches the status line');
	assert.ok(message.textContent.trim().length > 0, 'the card is never left blank');
});
