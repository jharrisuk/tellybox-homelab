const authMessage = document.querySelector('#authMessage');
const passwordField = document.querySelector('#password');
const passwordForm = document.querySelector('#passwordForm');
const loginForm = document.querySelector('#loginForm');
const uploadForm = document.querySelector('#uploadForm');

async function authRequest(route, body) {
	const response = await fetch(route, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
	const result = await response.json();
	if (!response.ok) throw new Error(result.error || 'Unable to update remote access. Please try again.');
	return result;
}

if (loginForm) loginForm.addEventListener('submit', async event => {
	event.preventDefault();
	const button = loginForm.querySelector('button');
	button.disabled = true;
	authMessage.textContent = 'Signing in...';
	try {
		await authRequest('/api/auth/login', { password: passwordField.value });
		passwordField.value = '';
		location.replace('/');
	} catch (error) { authMessage.textContent = error.message; }
	finally { button.disabled = false; }
});

if (uploadForm) {
	const input = document.querySelector('#uploadMbps');
	const message = document.querySelector('#uploadMessage');
	const button = uploadForm.querySelector('button[type=submit]');
	const describe = mbps => mbps ? `${mbps} Mbps total · up to ${(mbps / 8).toLocaleString(undefined, { maximumFractionDigits: 2 })} MB/s shared between remote transfers.` : 'Unlimited remote upload. Direct local streaming is always unrestricted.';
	authRequest('/api/auth/upload-limit').then(settings => {
		input.value = settings.defaultMbps??settings.mbps;
		for(const row of settings.schedule||[])addUploadPeriod(row);
		input.disabled = false; button.disabled = false;
		message.textContent = describe(settings.mbps);
	}).catch(error => { message.textContent = error.message; });
	uploadForm.addEventListener('submit', async event => {
		event.preventDefault(); button.disabled = true;
		message.textContent = 'Saving upload limit...';
		try {
			const result = await authRequest('/api/auth/upload-limit', { mbps:Number(input.value),schedule:[...document.querySelectorAll('#uploadPeriods .upload-period')].map(row=>({start:row.querySelector('[name=start]').value,end:row.querySelector('[name=end]').value,mbps:Number(row.querySelector('[name=mbps]').value)})) });
			message.textContent = 'Saved. ' + describe(result.mbps);
		} catch (error) { message.textContent = error.message; }
		finally { button.disabled = false; }
	});
}

if (passwordForm) {
	async function refreshTunnel() {
		const link = document.querySelector('#tunnelLink');
		const status = document.querySelector('#tunnelState');
		try {
			const tunnel = await authRequest('/api/auth/tunnel');
			link.hidden = !tunnel.url;
			if (tunnel.url) { link.href = tunnel.url; link.textContent = tunnel.url; }
			else { link.removeAttribute('href'); link.textContent = ''; }
			status.textContent = tunnel.connected ? (tunnel.homeAccess?.active ? 'Connected · home network recognised · sign-in required away from home' : 'Connected · sign-in required') : tunnel.url ? 'The connection is unavailable. Retrying automatically...' : 'The temporary address is unavailable. The tunnel may be restarting or stopped.';
			document.querySelector('#tunnelNote').textContent = tunnel.temporary === false
				? (tunnel.homeAccess?.active ? 'Use this address at home without signing in, or sign in away from home. Home recognition follows your public IP; browser administration stays on the local site; approved admin apps can manage settings remotely.' : 'Open this link away from home and sign in. This address stays the same when the home server restarts.')
				: 'Open this link away from home and sign in. The address changes when the temporary tunnel restarts; this page checks for updates every 15 seconds.';
		} catch {
			link.hidden = true;
			link.removeAttribute('href');
			link.textContent = '';
			status.textContent = 'Unable to check the address. Retrying automatically...';
		}
	}
	void refreshTunnel();
	setInterval(() => { if (!document.hidden) void refreshTunnel(); }, 15000);
	passwordForm.addEventListener('submit', async event => {
		event.preventDefault();
		if (passwordField.value !== document.querySelector('#confirmPassword').value) {
			authMessage.textContent = 'The passwords do not match.';
			return;
		}
		const button = passwordForm.querySelector('button');
		button.disabled = true;
		authMessage.textContent = 'Saving...';
		try {
			await authRequest('/api/auth/password', { password: passwordField.value });
			passwordForm.reset();
			document.querySelector('#passwordState').textContent = 'A remote access password is set.';
			authMessage.textContent = 'Password saved. Remote browsers must sign in again. Local access is unchanged.';
		} catch (error) { authMessage.textContent = error.message; }
		finally { button.disabled = false; }
	});
	document.querySelector('#revokeSessions').onclick = async () => {
		if (!confirm('Sign out all remote browsers? They will need the password to watch again.')) return;
		try { await authRequest('/api/auth/revoke', {}); authMessage.textContent = 'All remote browsers have been signed out.'; }
		catch (error) { authMessage.textContent = error.message; }
	};
}

authRequest('/api/auth/status').then(status => {
	// Email is the default whenever it is available. Telegram becomes a second
	// segment only when both channels are live; a single-channel install keeps
	// its existing panel and gets no selector.
	if (loginForm && status.email && status.telegram) setupLoginMethods(status);
	else if (loginForm && status.telegram) setupTelegramLogin(status);
	else if (loginForm && status.email) setupEmailLogin();
	if (passwordForm) { passwordForm.hidden = Boolean(status.email || status.telegram); document.querySelector('#passwordState').textContent = status.email ? 'Email sign-in is active. The shared password is not used.' : status.telegram ? 'Telegram sign-in is active. The shared password is not used.' : status.configured ? 'A remote access password is set.' : 'No remote password yet. Remote access stays locked until you set one.'; }
	if (loginForm && !status.configured && !status.email && !status.telegram) {
		authMessage.textContent = 'The owner needs to set a remote password from the local settings page first.';
		loginForm.querySelector('button').disabled = true;
	}
}).catch(error => { authMessage.textContent = error.message; });

// Both channels live: a two-segment radiogroup selects the panel and email is
// selected on load. Arrow keys, Home and End follow the ARIA radio pattern and
// keep focus in the group. Activation follows the radio contract too: Enter or
// Space on a segment selects it and leaves focus on the radio; only a pointer
// click moves focus into the selected panel's first field.
function setupLoginMethods(status = {}) {
	const group = document.querySelector('#loginMethods');
	const email = setupEmailLogin({ show: false });
	const telegram = setupTelegramLogin(status, { show: false });
	if (!email || !telegram) return;
	if (!group) { email.show(); return; }
	const buttons = [group.querySelector('#methodEmail'), group.querySelector('#methodTelegram')];
	let current = '';
	function paint(method) {
		buttons.forEach((button, index) => {
			const selected = index === (method === 'email' ? 0 : 1);
			button.setAttribute('aria-checked', String(selected));
			button.tabIndex = selected ? 0 : -1;
		});
	}
	function select(method, moveFocus = true) {
		if (method === current) { if (moveFocus) (method === 'email' ? email : telegram).focus(); return; }
		if (current === 'email') email.reset();
		else if (current === 'telegram') telegram.reset();
		authMessage.textContent = '';
		current = method;
		paint(method);
		if (method === 'email') { telegram.hide(); email.show(); }
		else { email.hide(); telegram.show(); }
		if (moveFocus) (method === 'email' ? email : telegram).focus();
	}
	// A keyboard activation reports detail 0; only a real pointer click may take
	// focus out of the radiogroup and into the panel's first field.
	const pointerClick = event => Boolean(event && event.detail > 0);
	buttons[0].onclick = event => select('email', pointerClick(event));
	buttons[1].onclick = event => select('telegram', pointerClick(event));
	group.onkeydown = event => {
		const index = Math.max(0, buttons.indexOf(document.activeElement));
		if (event.key === ' ' || event.key === 'Enter') {
			// Radio activation selects the option but keeps focus inside the group.
			event.preventDefault();
			select(index === 0 ? 'email' : 'telegram', false);
			buttons[index].focus();
			return;
		}
		if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
		event.preventDefault();
		let next = index;
		if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index + buttons.length - 1) % buttons.length;
		if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % buttons.length;
		if (event.key === 'Home') next = 0;
		if (event.key === 'End') next = buttons.length - 1;
		select(next === 0 ? 'email' : 'telegram', false);
		buttons[next].focus();
	};
	group.hidden = false;
	select('email', false);
}

// Dedicated Telegram sign-in. The request endpoint answers the same way for a
// linked, unlinked or unknown username, so this form must never claim that an
// account exists. The code step uses the shared challenge store.
function setupTelegramLogin(status = {}, options = {}) {
	const form = document.querySelector('#telegramLogin');
	const code = document.querySelector('#telegramCode');
	const botNote = document.querySelector('#telegramBotNote');
	// Account requests need owner approval before a code is sent, so the panel
	// gains a pending step that is separate from the code step.
	const pending = document.querySelector('#telegramPending');
	const pendingUser = document.querySelector('#pendingTelegram');
	const pendingCopy = document.querySelector('#telegramPendingCopy');
	const sendCode = document.querySelector('#sendTelegramCode');
	const changeUsername = document.querySelector('#changeTelegramUsername');
	const bot = status.telegramBot || 'tellybox_login_bot';
	if (!form || !code) return null;
	loginForm.hidden = true;
	const heading = document.querySelector('.auth-card h1');
	const description = document.querySelector('.auth-description');
	let challenge = '', active = false, generation = 0;
	const controller = {
		show() {
			active = true;
			form.hidden = false;
			code.hidden = true;
			if (pending) pending.hidden = true;
			heading.textContent = 'Welcome back.';
			description.textContent = 'Enter your Telegram username. If it is linked, we will send a sign-in code in Telegram.';
			if (botNote) botNote.textContent = status.telegramBot
				? 'Codes come from @' + status.telegramBot + '. They are sent only to the Telegram chat linked to your account.'
				: 'The login bot is starting. Try again in a moment.';
			if (pendingCopy) pendingCopy.textContent = `Request sent. Open @${bot} and press Start. The owner will approve your access, then press Send my code.`;
		},
		hide() {
			active = false;
			generation++;
			form.hidden = true;
			code.hidden = true;
			if (pending) pending.hidden = true;
		},
		reset() {
			generation++;
			challenge = '';
			code.hidden = true;
			code.reset();
			if (pending) pending.hidden = true;
			form.hidden = false;
			form.reset();
			form.querySelector('button').textContent = 'Continue with Telegram';
			authMessage.textContent = '';
		},
		focus() { form.elements.telegramUsername.focus(); }
	};
	const anotherUsername = () => { controller.reset(); form.elements.telegramUsername.focus(); };
	document.querySelector('#anotherTelegram').onclick = anotherUsername;
	if (changeUsername) changeUsername.onclick = anotherUsername;
	form.elements.telegramUsername.oninput = () => { form.querySelector('button').textContent = 'Continue with Telegram'; authMessage.textContent = ''; };
	form.onsubmit = async event => {
		event.preventDefault();
		const button = form.querySelector('button');
		const thisGen = generation;
		button.disabled = true;
		authMessage.textContent = 'Sending...';
		try {
			const result = await authRequest('/api/auth/telegram/code', { telegramUsername: form.elements.telegramUsername.value.trim() });
			// A response that lands after the panel was reset or hidden must not
			// reopen the code step for a method the guest has moved away from.
			if (!active || thisGen !== generation) return;
			if (result.status === 'pending') {
				challenge = '';
				form.hidden = true; code.hidden = true;
				if (pending) pending.hidden = false;
				if (pendingUser) {
					const handle = form.elements.telegramUsername.value.trim();
					pendingUser.textContent = handle.startsWith('@') ? handle : '@' + handle;
				}
				authMessage.textContent = '';
			} else if (result.challenge) {
				challenge = result.challenge;
				form.hidden = true; code.hidden = false;
				if (pending) pending.hidden = true;
				authMessage.textContent = 'If that username is linked, a code is on its way in Telegram.';
				code.elements.code.focus();
			} else throw Error('Please try again.');
		} catch (error) { if (active && thisGen === generation) authMessage.textContent = error.message; }
		finally { button.disabled = false; }
	};
	if (sendCode) sendCode.onclick = async () => {
		sendCode.disabled = true;
		try { await form.onsubmit({ preventDefault() {} }); }
		finally { sendCode.disabled = false; }
	};
	code.onsubmit = async event => {
		event.preventDefault();
		const button = code.querySelector('button');
		const thisGen = generation;
		button.disabled = true;
		try {
			await authRequest('/api/auth/email/verify', { challenge, code: code.elements.code.value, remember: true });
			if (!active || thisGen !== generation) return;
			code.reset();
			location.replace('/');
		} catch (error) { if (active && thisGen === generation) authMessage.textContent = error.message; }
		finally { button.disabled = false; }
	};
	if (options.show !== false) controller.show();
	return controller;
}

function setupEmailLogin(options = {}) {
	loginForm.hidden = true;
	const heading = document.querySelector('.auth-card h1');
	const description = document.querySelector('.auth-description');
	const form = document.querySelector('#emailLogin'), code = document.querySelector('#emailCode');
	const pending = document.querySelector('#approvalPending'), checkButton = document.querySelector('#checkApproval');
	function showPending() {
		form.hidden = code.hidden = true; pending.hidden = false;
		heading.textContent = 'Waiting for approval';
		description.textContent = 'The owner needs to approve your access.';
		// A check on entry has no typed address yet, so only show the line when
		// this page still knows which email is waiting.
		const line = document.querySelector('#pendingEmail'), address = form.elements.email.value.trim();
		if (line) { line.textContent = address; line.hidden = !address; }
	}
	function resetHeading() {
		pending.hidden = true;
		heading.textContent = 'Welcome back.';
		description.textContent = "Enter your email address. We'll send a sign-in code.";
	}
	let challenge = '', details, polling, active = false, generation = 0;
	async function check() {
		// A status read that started before the panel was reset or hidden must not
		// paint a stale pending or approved card into a panel the guest left.
		const thisGen = generation;
		try {
			const result = await authRequest('/api/auth/email/me');
			if (!active || thisGen !== generation) return;
			if (result.status === 'approved') { clearInterval(polling); location.replace('/'); }
			else if (result.status === 'pending') { showPending(); if (!polling) polling = setInterval(check, 10000); }
			else if (polling) { clearInterval(polling); polling = null; form.hidden = false; authMessage.textContent = 'Please sign in again.'; }
		} catch { if (active && thisGen === generation) authMessage.textContent = "Unable to check approval. We'll try again shortly."; }
	}
	const controller = {
		show() {
			active = true;
			pending.hidden = true;
			form.hidden = false;
			code.hidden = true;
			resetHeading();
			// Check on entry so an existing pending approval (and its poll) surfaces
			// on the first paint instead of waiting for a fresh submission.
			void check();
		},
		hide() {
			active = false;
			generation++;
			clearInterval(polling); polling = null;
			form.hidden = true;
			code.hidden = true;
			pending.hidden = true;
		},
		reset() {
			generation++;
			clearInterval(polling); polling = null;
			challenge = ''; details = undefined;
			pending.hidden = true;
			code.hidden = true;
			code.reset();
			form.hidden = false;
			form.reset();
			form.querySelector('button').textContent = 'Continue';
			resetHeading();
			authMessage.textContent = '';
		},
		focus() { form.elements.email.focus(); }
	};
	form.onsubmit = async event => {
		event.preventDefault(); const button = form.querySelector('button'); const thisGen = generation;
		button.disabled = checkButton.disabled = true;
		details = { remember: form.elements.remember.checked };
		try {
			const result = await authRequest('/api/auth/email/code', { email: form.elements.email.value.trim() });
			if (!active || thisGen !== generation) return;
			if (result.status === 'pending') {
				challenge = ''; showPending();
				authMessage.textContent = 'Still awaiting approval. You can close this page.';
			} else if (result.challenge) {
				resetHeading();
				challenge = result.challenge; form.hidden = true; code.hidden = false; code.elements.code.focus();
				authMessage.textContent = 'Check your inbox for an eight-digit code.';
			} else throw Error('Please try again.');
		}
		catch (error) { if (active && thisGen === generation) authMessage.textContent = error.message; } finally { button.disabled = checkButton.disabled = false; }
	};
	code.onsubmit = async event => {
		event.preventDefault(); const button = code.querySelector('button'); const thisGen = generation; button.disabled = true;
		try {
			await authRequest('/api/auth/email/verify', { challenge, code: code.elements.code.value, ...details });
			if (!active || thisGen !== generation) return;
			code.reset(); await check();
		}
		catch (error) { if (active && thisGen === generation) authMessage.textContent = error.message; } finally { button.disabled = false; }
	};
	form.elements.email.oninput = () => { challenge = ''; form.querySelector('button').textContent = 'Continue'; authMessage.textContent = ''; };
	const anotherEmail = () => {
		generation++;
		clearInterval(polling); polling = null; challenge = '';
		pending.hidden = true; form.hidden = false; code.hidden = true; code.reset();
		form.querySelector('button').textContent = 'Continue'; resetHeading(); authMessage.textContent = '';
		form.elements.email.focus();
	};
	document.querySelector('#anotherCode').onclick = anotherEmail;
	document.querySelector('#changePendingEmail').onclick = anotherEmail;
	checkButton.onclick = () => form.onsubmit({ preventDefault() {} });
	if (options.show !== false) controller.show();
	return controller;
}

function addUploadPeriod(value={start:'18:00',end:'23:00',mbps:25}){
	const row=document.createElement('div');row.className='upload-period';
	for(const [name,label,type] of [['start','From','time'],['end','Until','time'],['mbps','Mbps','number']]){const field=document.createElement('label');field.textContent=label;const input=document.createElement('input');input.type=type;input.name=name;input.value=value[name];input.required=true;if(type==='number'){input.min=0;input.max=1000;input.step=1;}field.append(input);row.append(field);}
	const remove=document.createElement('button');remove.type='button';remove.className='button quiet';remove.textContent='×';remove.setAttribute('aria-label','Remove time period');remove.onclick=()=>row.remove();row.append(remove);document.querySelector('#uploadPeriods').append(row);
}
document.querySelector('#addUploadPeriod')?.addEventListener('click',()=>addUploadPeriod());
