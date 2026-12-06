// Pure access helpers. Kept DOM-free so tests can evaluate this block alone.
const accessCapabilityLabels = Object.freeze({ live: 'Live TV', vod: 'VOD', local: 'Local content', recordings: 'Recordings' });
const accessPresets = Object.freeze({
	family: { label: 'Family', expiryDays: null, capabilities: { live: true, vod: true, local: true, recordings: true } },
	kids: { label: 'Kids', expiryDays: null, capabilities: { live: true, vod: true, local: true, recordings: false } },
	guest: { label: 'Guest', expiryDays: 7, capabilities: { live: true, vod: true, local: false, recordings: false } },
	adult: { label: 'Adult', expiryDays: null, capabilities: { live: true, vod: true, local: true, recordings: true } }
});
function accessCapabilities(capabilities) {
	const result = {};
	for (const name of Object.keys(accessCapabilityLabels)) result[name] = capabilities?.[name] !== false;
	return result;
}
function capabilitySummary(capabilities) {
	const caps = accessCapabilities(capabilities);
	const allowed = Object.keys(accessCapabilityLabels).filter(name => caps[name]).map(name => accessCapabilityLabels[name]);
	if (allowed.length === Object.keys(accessCapabilityLabels).length) return 'All features allowed: Live TV, VOD, local content and recordings.';
	if (!allowed.length) return 'No content features allowed.';
	const hidden = Object.keys(accessCapabilityLabels).filter(name => !caps[name]).map(name => accessCapabilityLabels[name]);
	return 'Allowed: ' + allowed.join(', ') + '. Hidden: ' + hidden.join(', ') + '.';
}
function accessExpiryDate(expiry) {
	if (expiry === null || expiry === undefined || expiry === '') return '';
	const date = new Date(Number(expiry));
	if (!Number.isFinite(date.getTime())) return '';
	const pad = value => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function accessExpiryValue(value, never) {
	if (never) return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
	if (!match) throw Error('Choose an expiry date or Never.');
	const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999);
	if (!Number.isFinite(date.getTime()) || date.getFullYear() !== Number(match[1]) || date.getMonth() !== Number(match[2]) - 1 || date.getDate() !== Number(match[3])) throw Error('Choose a valid expiry date or Never.');
	return date.getTime();
}
function accessExpiryLabel(expiry, expired = false) {
	if (expiry === null || expiry === undefined) return 'Never expires';
	const date = new Date(Number(expiry));
	if (!Number.isFinite(date.getTime())) return 'Never expires';
	return (expired ? 'Expired on ' : 'Expires ') + date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
function accessState(person) {
	return person?.expired ? 'expired' : (person?.status || 'pending');
}
// A Telegram-only requester has no email address. The directory and its
// confirmations label them by @username instead of showing an empty row.
function personIdentity(person) {
	if (!person) return '';
	return person.email || (person.telegramUsername ? '@' + person.telegramUsername : person.name || 'Telegram request');
}
function accessPreset(name, now = Date.now()) {
	const preset = accessPresets[name];
	if (!preset) return null;
	return { expiry: preset.expiryDays === null ? null : now + preset.expiryDays * 86400000, capabilities: { ...preset.capabilities } };
}
let peopleDirectory = { people: [], apps: [], devices: {}, localBrowsers: [], telegram: null };
const accessCounts = { accounts: 0, devices: 0 };
function peopleElement(tag, text, className) {
	const element = document.createElement(tag);
	if (text) element.textContent = text;
	if (className) element.className = className;
	return element;
}
function peopleButton(text, run, primary = false) {
	const button = peopleElement('button', text, 'button ' + (primary ? 'primary' : 'secondary'));
	button.type = 'button'; button.onclick = run; return button;
}
function updateAccessSummary(kind, count) {
	accessCounts[kind] = count;
	const total = accessCounts.accounts + accessCounts.devices;
	const summary = document.querySelector('#approvalSummary');
	if (summary) summary.textContent = total ? `${total} awaiting approval` : 'All caught up';
	const linkedPending = peopleDirectory.apps.filter(device => device.status === 'pending' && peopleDirectory.people.some(person => person.id === peopleDirectory.devices?.[device.id])).length;
	for (const [name, pending] of [['accounts', accessCounts.accounts + linkedPending], ['devices', Math.max(0, accessCounts.devices - linkedPending)]]) {
		const tab = document.querySelector(`[data-access-tab="${name}"] .access-count`);
		if (tab) { tab.textContent = pending ? String(pending) : ''; tab.hidden = !pending; }
	}
}
function filterAccessRows() {
	const query = document.querySelector('#accessSearch')?.value.trim().toLowerCase() || '';
	const status = document.querySelector('#accountStatus')?.value || 'all';
	for (const row of document.querySelectorAll('[data-access-search]')) {
		row.hidden = !row.dataset.accessSearch.includes(query) || (row.dataset.accountStatus && status !== 'all' && row.dataset.accountStatus !== status);
	}
	for (const panel of document.querySelectorAll('[data-access-panel]')) {
		const empty = panel.querySelector('.access-empty');
		if (empty) empty.hidden = Boolean(panel.querySelector('[data-access-search]:not([hidden])'));
	}
}
function showAccessPanel(name) {
	for (const tab of document.querySelectorAll('[data-access-tab]')) {
		const active = tab.dataset.accessTab === name;
		tab.classList.toggle('active', active); tab.setAttribute('aria-pressed', String(active));
	}
	for (const panel of document.querySelectorAll('[data-access-panel]')) panel.hidden = panel.dataset.accessPanel !== name;
	filterAccessRows();
}
for (const tab of document.querySelectorAll('[data-access-tab]')) tab.onclick = () => showAccessPanel(tab.dataset.accessTab);
document.querySelector('#accessSearch').oninput = filterAccessRows;
document.querySelector('#accountStatus').onchange = filterAccessRows;
document.querySelector('#refreshPeople').onclick = () => { void load(); };
	document.querySelector('#accountSort')?.addEventListener('change', () => { void loadPeople(peopleDirectory); });

function peopleDialog(title) {
	const dialog = peopleElement('dialog', null, 'device-dialog account-dialog');
	const heading = peopleElement('div', null, 'settings-heading');
	const id = 'accountDialogTitle';
	const label = peopleElement('h2', title); label.id = id; dialog.setAttribute('aria-labelledby', id);
	heading.append(label, peopleButton('Close', () => dialog.close())); dialog.append(heading);
	dialog.addEventListener('close', () => dialog.remove());
	document.body.append(dialog); return dialog;
}
function accountDevices(person, includeDeclined = false) {
	const statuses = includeDeclined ? ['approved', 'pending', 'declined'] : ['approved', 'pending'];
	return peopleDirectory.apps.filter(device => statuses.includes(device.status) && peopleDirectory.devices?.[device.id] === person.id);
}
function peopleStatus(person) {
	return { pending: 'Awaiting approval', approved: 'Approved', revoked: 'Blocked' }[person.status] || person.status;
}
function linkedDeviceButton(device) {
	const button = peopleButton('Manage', async () => {
		button.disabled = true;
		try {
			const [{ devices }, favourites] = await Promise.all([authRequest('/api/apps'), authRequest('/api/favourites/manage')]);
			const current = devices.find(entry => entry.id === device.id);
			if (!current) throw Error('This device is no longer available. Refresh the list.');
			await manage(current, favourites);
		} catch (error) { document.querySelector('#peopleMessage').textContent = error.message; }
		finally { button.disabled = false; }
	});
	button.setAttribute('aria-label', 'Manage ' + device.name); return button;
}
function addPersonLink(parent, device, directory, onSaved) {
	const section = peopleElement('section', null, 'account-link');
	section.append(peopleElement('h3', 'Account'));
	const label = peopleElement('label', 'Link to email account', 'auth-field');
	const select = document.createElement('select');
	select.setAttribute('aria-label', 'Link to email account');
	select.append(new Option('Separate device · no email account', ''));
	const peopleById = new Map(directory.people.map(person => [person.id, person]));
	for (const person of directory.people.filter(p => p.status === 'approved')) {
		select.append(new Option(personIdentity(person) + (person.expired ? ' · Expired · no access until renewed' : ''), person.id));
	}
	const current = directory.devices?.[device.id] || '';
	// Keep a blocked account visible; opening a dialog must never silently unlink it.
	const existing = peopleById.get(current);
	if (existing && existing.status !== 'approved') select.append(new Option(personIdentity(existing) + ' · ' + peopleStatus(existing), existing.id));
	select.value = current; label.append(select); section.append(label);
	section.append(peopleElement('p', 'Linked devices share this account’s favourites and allowances. Device admin rights stay separate.', 'auth-note'));
	const expiredNote = peopleElement('p', '', 'auth-note account-expired-note'); expiredNote.hidden = true; section.append(expiredNote);
	const message = peopleElement('p'); message.setAttribute('role', 'status');
	const selectedPerson = () => peopleById.get(select.value);
	const update = () => {
		save.disabled = select.value === current;
		const selected = selectedPerson(), linked = peopleById.get(current);
		if (selected?.expired) {
			expiredNote.hidden = false;
			expiredNote.textContent = personIdentity(selected) + ' has expired. Linking this device will cut it off until the account expiry is extended.';
		} else if (current && linked?.expired) {
			expiredNote.hidden = false;
			expiredNote.textContent = 'This device is linked to an expired account and has no access until the expiry is extended.';
		} else {
			expiredNote.hidden = true; expiredNote.textContent = '';
		}
	};
	const save = peopleButton('Save account link', async () => {
		const selected = selectedPerson();
		if (selected?.expired && !confirm(personIdentity(selected) + ' has expired. Linking this device will cut it off until the account expiry is extended. Continue?')) return;
		save.disabled = true;
		try {
			await authRequest('/api/people', { action: select.value ? 'device' : 'unlink', id: select.value, deviceId: device.id });
			await loadPeople(); await onSaved();
		} catch (error) { message.textContent = error.message; save.disabled = false; }
	});
	select.onchange = update; update();
	section.append(save, message); parent.append(section);
	if (current) section.append(peopleElement('p', 'Allowances are managed from the linked account.', 'auth-note'));
}
function devicePlatformLabel(device) { return device.platform === 'tv' ? 'TV' : device.platform === 'phone' ? 'Phone' : ''; }
function platformCounts(person) {
	const counts = { phone: 0, tv: 0 };
	for (const device of accountDevices(person)) if (device.platform === 'phone' || device.platform === 'tv') counts[device.platform]++;
	return counts;
}
// Q70: claim a link code shown on a device, binding it to this account. The
// server enforces the platform allowance and returns the exact over-limit copy.
function addLinkCodeControl(parent, person, onLinked) {
	const section = peopleElement('section', null, 'account-link');
	section.append(peopleElement('h3', 'Link device'));
	section.append(peopleElement('p', 'Open Tellybox on the phone or TV and enter the 8-character code it shows here. A pending TV approval code works too. Codes work once and expire.', 'auth-note'));
	const form = peopleElement('form');
	const label = peopleElement('label', 'Device code', 'auth-field');
	const input = document.createElement('input');
	input.maxLength = 8; input.required = true; input.autocomplete = 'off'; input.setAttribute('aria-label', 'Device code');
	input.style.textTransform = 'uppercase';
	label.append(input); form.append(label);
	const message = peopleElement('p'); message.setAttribute('role', 'status');
	const submit = peopleButton('Link device', async () => {
		if (!form.reportValidity()) return;
		submit.disabled = true; message.textContent = 'Linking...';
		try {
			const result = await authRequest('/api/people/link-code', { code: input.value.trim(), personId: person.id });
			message.textContent = 'Linked ' + (result.device?.name || 'device') + '.';
			input.value = '';
			await onLinked();
		} catch (error) { message.textContent = error.message; }
		finally { submit.disabled = false; }
	}, true);
	form.append(submit); form.onsubmit = event => { event.preventDefault(); submit.onclick(); };
	section.append(form, message); parent.append(section);
	return { message };
}
async function applyGuestDownloadPolicy(id) {
	const key = 'person:' + id, current = await authRequest('/api/account-limits/' + key);
	await authRequest('/api/account-limits/' + key, {
		minutes: Number(current?.minutes) || 0,
		dailyMinutes: Number(current?.dailyMinutes) || 0,
		maxSessions: Number(current?.maxSessions) || 0,
		maxPhones: current?.maxPhones ?? 1,
		maxTvs: current?.maxTvs ?? 1,
		downloads: false
	});
}
function addAccessControls(parent, person) {
	const section = peopleElement('section', null, 'account-link account-access');
	section.append(peopleElement('h3', 'Expiry & features'));
	section.append(peopleElement('p', 'Choose Never or an expiry date. Expired accounts cannot sign in or watch anything; linked devices stop too.', 'auth-note'));
	const message = peopleElement('p'); message.setAttribute('role', 'status');
	const presetLabel = peopleElement('label', 'Preset', 'auth-field');
	const preset = document.createElement('select'); preset.id = 'accessPreset';
	preset.append(new Option('Custom', 'custom'));
	for (const [name, definition] of Object.entries(accessPresets)) preset.append(new Option(definition.label, name));
	preset.value = 'custom'; presetLabel.append(preset); section.append(presetLabel);
	const neverRow = peopleElement('label', 'Never expires', 'preference-row');
	const never = document.createElement('input'); never.type = 'checkbox'; never.id = 'accessNever'; never.name = 'never';
	never.checked = person.expiry === null || person.expiry === undefined; neverRow.append(never); section.append(neverRow);
	const dateLabel = peopleElement('label', 'Expiry date', 'auth-field');
	const date = document.createElement('input'); date.type = 'date'; date.id = 'accessExpiry'; date.name = 'expiry';
	date.value = accessExpiryDate(person.expiry); date.disabled = never.checked; date.required = !never.checked;
	dateLabel.append(date); section.append(dateLabel);
	never.onchange = () => { date.disabled = never.checked; date.required = !never.checked; if (never.checked) date.value = ''; };
	const features = peopleElement('fieldset', null, 'account-group account-features');
	features.append(peopleElement('legend', 'Features'));
	const toggles = {};
	for (const [name, label] of Object.entries(accessCapabilityLabels)) {
		const row = peopleElement('label', label, 'preference-row');
		const input = document.createElement('input'); input.type = 'checkbox'; input.id = 'accessCapability-' + name; input.name = name;
		input.checked = person.capabilities?.[name] !== false; row.append(input); features.append(row); toggles[name] = input;
	}
	section.append(features);
	const summary = peopleElement('p', capabilitySummary(person.capabilities), 'auth-note account-capability-summary'); summary.id = 'accessSummary'; section.append(summary);
	const refreshSummary = () => { summary.textContent = capabilitySummary(Object.fromEntries(Object.entries(toggles).map(([name, input]) => [name, input.checked]))); };
	for (const input of Object.values(toggles)) input.onchange = () => { preset.value = 'custom'; refreshSummary(); };
	preset.onchange = () => {
		if (preset.value === 'custom') return;
		const values = accessPreset(preset.value);
		if (!values) return;
		never.checked = values.expiry === null; date.disabled = never.checked; date.required = !never.checked;
		date.value = accessExpiryDate(values.expiry);
		for (const [name, input] of Object.entries(toggles)) input.checked = values.capabilities[name] !== false;
		refreshSummary();
	};
	const telegram = !person.telegramUsername && !person.telegramChatId
		? 'Telegram sign-in is not linked yet.'
		: 'Telegram: @' + (person.telegramUsername || 'linked') + ' · linked' + (person.loginChannel === 'telegram' ? ' · preferred sign-in' : '');
	section.append(peopleElement('p', telegram, 'auth-note account-telegram'));
	const actions = peopleElement('div', null, 'people-actions');
	const save = peopleButton('Save access', async () => {
		save.disabled = true; message.textContent = 'Saving...';
		try {
			const expiry = accessExpiryValue(date.value, never.checked);
			const capabilities = Object.fromEntries(Object.entries(toggles).map(([name, input]) => [name, input.checked]));
			const body = { id: person.id, action: 'access', expiry, capabilities };
			const selected = preset.value;
			if (selected !== 'custom') body.preset = selected;
			await authRequest('/api/people', body);
			let note = 'Access updated.';
			if (selected === 'guest') {
				try { await applyGuestDownloadPolicy(person.id); note += ' Downloads disabled for the guest preset.'; }
				catch { note += ' Guest saved, but downloads could not be disabled automatically.'; }
			}
			await loadPeople(); dialog.close();
			document.querySelector('#peopleMessage').textContent = note;
		} catch (error) { message.textContent = error.message; save.disabled = false; }
	}, true);
	save.id = 'accessSave';
	actions.append(save); section.append(actions);
	section.append(message);
	parent.append(section);
}
function addTelegramLinkControl(parent, person) {
	const state = peopleDirectory.telegram || {};
	const bot = String(state.username || '').replace(/^@/, '');
	const enabled = Boolean(state.enabled);
	const section = peopleElement('section', null, 'account-link account-telegram-link');
	section.append(peopleElement('h3', 'Telegram sign-in'));
	const card = peopleElement('div', null, 'account-telegram-card');
	const description = peopleElement('p', '', 'auth-note');
	const actions = peopleElement('div', null, 'people-actions');
	const message = peopleElement('p', '', 'telegram-copy');
	message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite');
	const codeBox = peopleElement('div', null, 'account-telegram-code telegram-code-card'); codeBox.hidden = true;
	codeBox.append(peopleElement('p', 'One-time code', 'telegram-code-label'));
	const codeRow = peopleElement('div', null, 'telegram-code-row');
	const code = peopleElement('code', '', 'telegram-code-value'); code.id = 'telegramLinkCode';
	code.setAttribute('tabindex', '0'); code.setAttribute('aria-label', 'One-time code');
	const copy = peopleButton('Copy code', copyCode);
	const copyNote = peopleElement('p', '', 'telegram-copy'); copyNote.setAttribute('aria-live', 'polite');
	codeRow.append(code, copy);
	const instruction = peopleElement('p', '', 'auth-note');
	const link = document.createElement('a'); link.className = 'button secondary'; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Open Telegram';
	const check = peopleButton('Check now', checkNow);
	const codeActions = peopleElement('div', null, 'people-actions'); codeActions.append(link, check);
	const expiry = peopleElement('p', '', 'auth-note account-telegram-expiry');
	const status = peopleElement('p', '', 'telegram-status');
	status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
	codeBox.append(codeRow, copyNote, instruction, codeActions, expiry, status);
	card.append(description, actions, codeBox, message);
	section.append(card);
	parent.append(section);
	let timer = null, poll = null, copyTimer = null, deadline = 0, done = false, checking = false;
	const stopTimers = () => {
		if (timer) { clearInterval(timer); timer = null; }
		if (poll) { clearInterval(poll); poll = null; }
		if (copyTimer) { clearTimeout(copyTimer); copyTimer = null; }
	};
	parent.addEventListener('close', stopTimers);
	async function copyCode() {
		const value = code.textContent;
		if (!value) return;
		let copied = false;
		try {
			if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(value); copied = true;
			}
		} catch { copied = false; }
		if (!copied) {
			try {
				const selection = document.getSelection?.();
				const range = document.createRange?.();
				if (selection && range && document.execCommand) {
					range.selectNodeContents(code);
					selection.removeAllRanges(); selection.addRange(range);
					copied = document.execCommand('copy') === true;
					selection.removeAllRanges();
				}
			} catch { copied = false; }
		}
		if (!copied) { copyNote.textContent = 'Copy failed. Select the code and press Ctrl+C.'; return; }
		copy.textContent = 'Copied';
		copyNote.textContent = 'Copied to clipboard.';
		if (copyTimer) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => { copy.textContent = 'Copy code'; copyNote.textContent = ''; }, 2000);
	}
	function showCountdown(expires) {
		if (timer) clearInterval(timer);
		const tick = () => {
			const left = Math.max(0, Number(expires) - Date.now());
			const seconds = Math.floor(left / 1000), minutes = Math.floor(seconds / 60);
			expiry.textContent = left > 0 ? `Expires in ${minutes}:${String(seconds % 60).padStart(2, '0')} · works once` : 'Tap Link Telegram for a new code.';
			if (!left) {
				if (timer) { clearInterval(timer); timer = null; }
				if (poll) { clearInterval(poll); poll = null; }
				if (!done) { actions.hidden = false; start.textContent = 'Link Telegram'; }
			}
		};
		tick(); timer = setInterval(tick, 1000);
	}
	async function readTelegramLink() {
		const directory = await authRequest('/api/people');
		return (directory?.people || []).find(candidate => candidate.id === person.id) || null;
	}
	function startPoll() {
		if (poll) clearInterval(poll);
		poll = setInterval(async () => {
			if (done || !parent.open) { stopTimers(); return; }
			if (!deadline || Date.now() >= deadline || checking) return;
			checking = true;
			try {
				const fresh = await readTelegramLink();
				if (fresh?.telegramChatId) linkSucceeded(fresh);
			} catch { /* the next poll retries */ }
			finally { checking = false; }
		}, 5000);
	}
	function linkSucceeded(fresh) {
		if (done) return;
		done = true;
		stopTimers();
		status.dataset.tone = 'ok';
		status.textContent = 'Linked as @' + (fresh.telegramUsername || 'linked');
		message.textContent = '';
		copyNote.textContent = '';
		document.querySelector('#peopleMessage').textContent = 'Telegram linked as @' + (fresh.telegramUsername || 'linked') + '.';
		setTimeout(() => { if (parent.open) parent.close(); }, 700);
	}
	async function checkNow() {
		if (done) return;
		check.disabled = true;
		status.dataset.tone = '';
		status.textContent = 'Checking...';
		try {
			const fresh = await readTelegramLink();
			if (fresh?.telegramChatId) linkSucceeded(fresh);
			else status.textContent = 'Not linked yet. Tap Open Telegram and press Start, then check again.';
		} catch (error) { status.textContent = error.message; }
		finally { check.disabled = false; }
	}
	async function mint() {
		stopTimers();
		done = false; deadline = 0;
		start.disabled = true;
		message.textContent = 'Creating a one-time code...';
		try {
			const result = await authRequest('/api/people', { id: person.id, action: 'telegram-link' });
			code.textContent = result.code;
			link.href = result.url;
			instruction.textContent = 'Tap Open Telegram and press Start. That sends the code for you.';
			codeBox.hidden = false;
			actions.hidden = true;
			description.hidden = true;
			copy.textContent = 'Copy code';
			copyNote.textContent = '';
			status.dataset.tone = '';
			status.textContent = 'Waiting for @' + (bot || 'the bot') + ' to confirm...';
			message.textContent = '';
			deadline = Number(result.expires) || 0;
			showCountdown(result.expires);
			startPoll();
		} catch (error) { message.textContent = error.message; }
		finally { start.disabled = false; }
	}
	if (!enabled) {
		description.textContent = 'Telegram sign-in is not set up yet. The owner needs to add the Telegram login bot under Installation settings. Email sign-in still works.';
		const disabled = peopleButton('Link Telegram', () => {}, false); disabled.disabled = true;
		actions.append(disabled); return;
	}
	if (person.telegramChatId) {
		description.textContent = '@' + (person.telegramUsername || 'linked') + ' is linked. Sign-in codes will always arrive in this Telegram chat, even if you change your Telegram username.';
		const unlink = peopleButton('Unlink Telegram', async () => {
			if (!confirm('Remove Telegram sign-in for ' + personIdentity(person) + '? Email sign-in still works.')) return;
			unlink.disabled = true; message.textContent = 'Unlinking...';
			try {
				await authRequest('/api/people', { id: person.id, action: 'telegram-unlink' });
				await loadPeople(); parent.close();
				document.querySelector('#peopleMessage').textContent = 'Telegram unlinked. Email sign-in still works.';
			} catch (error) { message.textContent = error.message; unlink.disabled = false; }
		});
		actions.append(unlink);
		return;
	}
	description.textContent = bot
		? 'Sign in with Telegram instead of an email code. You only need to link once; the bot only sends sign-in codes.'
		: 'The login bot is starting. Try again in a moment.';
	const start = peopleButton('Link Telegram', mint, true);
	actions.append(start);
	if (person.telegramLinkPending) {
		message.textContent = 'You started linking earlier. Tap Link Telegram for a new code.';
	}
}
function managePerson(person) {
	const dialog = peopleDialog('Manage account');
	const state = accessState(person);
	dialog.append(peopleElement('p', personIdentity(person), 'account-email'), peopleElement('span', state === 'expired' ? 'Expired' : peopleStatus(person), 'access-badge ' + state));
	dialog.append(peopleElement('p', 'Account: ' + peopleStatus(person) + ' · ' + accessExpiryLabel(person.expiry, person.expired) + ' · ' + capabilitySummary(person.capabilities), 'auth-note account-state'));
	const devices = accountDevices(person, true), browsers = peopleDirectory.localBrowsers.filter(b => b.personId === person.id);
	const linked = peopleElement('section', null, 'account-link'); linked.append(peopleElement('h3', 'Linked devices & browsers'));
	const initialCounts = platformCounts(person);
	const countsLine = peopleElement('p', `Phones ${initialCounts.phone} · TVs ${initialCounts.tv}`, 'auth-note account-allowances');
	const showCounts = limits => {
		const counts = platformCounts(person);
		countsLine.textContent = allowanceLine({ phone: { used: counts.phone, limit: limits.maxPhones ?? 1 }, tv: { used: counts.tv, limit: limits.maxTvs ?? 1 } });
	};
	linked.append(countsLine);
	if (!devices.length && !browsers.length) linked.append(peopleElement('p', 'No devices or home browsers linked.', 'auth-note'));
	else {
		const list = peopleElement('ul', null, 'account-linked-list');
		for (const entry of [...devices, ...browsers]) {
			const platform = devicePlatformLabel(entry);
			list.append(peopleElement('li', entry.name + (platform ? ' · ' + platform : '')));
		}
		linked.append(list);
	}
	linked.append(peopleButton('Link another device', () => { dialog.close(); showAccessPanel('devices'); })); dialog.append(linked);
	addAccessControls(dialog, person);
	addTelegramLinkControl(dialog, person);
	const limitsControl = addAccountLimits(dialog, 'person:' + person.id, showCounts);
	addLinkCodeControl(dialog, person, async () => { await loadPeople(); limitsControl.refresh(); });
	const controls = peopleElement('section', null, 'account-link'); controls.append(peopleElement('h3', 'Access'));
	controls.append(peopleElement('p', 'Controls email sign-in. Linked apps keep their separate device approval.', 'auth-note'));
	const actions = peopleElement('div', null, 'people-actions'); controls.append(actions);
	const message = peopleElement('p'); message.setAttribute('role', 'status'); controls.append(message); dialog.append(controls);
	const options = person.status === 'approved' ? ['revoke', 'remove'] : person.status === 'pending' ? ['approve', 'revoke', 'remove'] : ['approve', 'remove'];
	if (person.status === 'approved' && ['failed', 'sending'].includes(person.approvalEmailStatus)) {
		controls.prepend(peopleElement('p', person.approvalEmailStatus === 'failed' ? 'Approval email wasn’t sent.' : 'Approval email is sending.', 'auth-note'));
		options.unshift('notify-approval');
	}
	for (const action of options) {
		const button = peopleButton({ approve: 'Approve access', revoke: 'Block access', remove: 'Delete account', 'notify-approval': 'Retry approval email' }[action], async () => {
			if (action === 'revoke' && !confirm('Block email sign-in for ' + personIdentity(person) + '? Their web sessions will end and they cannot request a code. Approved apps keep their device access. No email will be sent.')) return;
			if (action === 'remove' && !confirm('Delete ' + personIdentity(person) + '? Browser access and device links will be removed. They can request approval again. No email will be sent.')) return;
			for (const control of actions.querySelectorAll('button')) control.disabled = true;
			try {
				const result = await authRequest('/api/people', { id: person.id, action });
				await load(); dialog.close();
				document.querySelector('#peopleMessage').textContent = result.expiryCleared ? 'Access approved · expired date cleared.' : result.approvalEmail === 'failed' ? 'Access approved, but the email could not be sent. Open Manage to retry.' : result.approvalEmail === 'sent' ? 'Approved · email sent.' : action === 'remove' ? 'Account deleted.' : action === 'revoke' ? 'Account blocked.' : action === 'approve' ? 'Approved.' : 'Account updated.';
			} catch (error) { message.textContent = error.message; for (const control of actions.querySelectorAll('button')) control.disabled = false; }
		}, action === 'approve');
		actions.append(button);
	}
	dialog.showModal();
}
function manageHomeBrowser(browser) {
	const dialog = peopleDialog('Manage home browser');
	const form = peopleElement('form'); dialog.append(form);
	const nameLabel = peopleElement('label', 'Browser name', 'auth-field'), name = document.createElement('input');
	name.value = browser.name; name.required = true; name.minLength = 2; name.maxLength = 80; nameLabel.append(name); form.append(nameLabel);
	const label = peopleElement('label', 'Favourites account', 'auth-field'), select = document.createElement('select');
	select.setAttribute('aria-label', 'Favourites account');
	select.append(new Option('Shared Home favourites', ''));
	const peopleById = new Map(peopleDirectory.people.map(person => [person.id, person]));
	for (const person of peopleDirectory.people.filter(p => p.status === 'approved')) {
		select.append(new Option(personIdentity(person) + (person.expired ? ' · Expired · no access until renewed' : ''), person.id));
	}
	const linkedPerson = peopleById.get(browser.personId);
	if (linkedPerson && linkedPerson.status !== 'approved') select.append(new Option(personIdentity(linkedPerson) + ' · ' + peopleStatus(linkedPerson), linkedPerson.id));
	select.value = browser.personId || ''; label.append(select); form.append(label);
	form.append(peopleElement('p', 'No sign-in needed at home. Linking uses this person’s favourites and includes them in Home.', 'auth-note'));
	const expiredNote = peopleElement('p', '', 'auth-note account-expired-note'); expiredNote.hidden = true; form.append(expiredNote);
	const selectedPerson = () => peopleById.get(select.value);
	const updateNote = () => {
		const selected = selectedPerson(), linked = peopleById.get(browser.personId);
		if (selected?.expired) {
			expiredNote.hidden = false;
			expiredNote.textContent = personIdentity(selected) + ' has expired. Linking this browser will restrict it until the account expiry is extended.';
		} else if (browser.personId && linked?.expired) {
			expiredNote.hidden = false;
			expiredNote.textContent = 'This browser is linked to an expired account and is restricted until the expiry is extended.';
		} else {
			expiredNote.hidden = true; expiredNote.textContent = '';
		}
	};
	select.onchange = updateNote; updateNote();
	const info = peopleElement('details'); info.append(peopleElement('summary', 'Browser details'), peopleElement('p', browser.browser, 'auth-note')); form.append(info);
	const message = peopleElement('p'); message.setAttribute('role', 'status');
	const controls = peopleElement('div', null, 'people-actions');
	const save = peopleElement('button', 'Save changes', 'button primary'); save.type = 'submit';
	const remove = peopleButton('Remove browser', async () => {
		if (!confirm('Remove this browser link? No sign-in needed at home. It will appear as a new browser next time.')) return;
		save.disabled = remove.disabled = true;
		try { await authRequest('/api/people/browsers', { id: browser.id, action: 'remove' }); await loadPeople(); dialog.close(); }
		catch (error) { message.textContent = error.message; save.disabled = remove.disabled = false; }
	});
	controls.append(save, remove); form.append(controls, message);
	form.onsubmit = async event => {
		event.preventDefault(); if (!form.reportValidity()) return;
		const selected = selectedPerson();
		if (select.value !== (browser.personId || '') && selected?.expired && !confirm(personIdentity(selected) + ' has expired. Linking this browser will restrict it until the account expiry is extended. Continue?')) return;
		save.disabled = remove.disabled = true;
		try {
			if (name.value !== browser.name) await authRequest('/api/people/browsers', { id: browser.id, action: 'rename', name: name.value });
			if (select.value !== (browser.personId || '')) await authRequest('/api/people/browsers', { id: browser.id, action: 'link', personId: select.value });
			await loadPeople(); dialog.close();
		} catch (error) { message.textContent = error.message; save.disabled = remove.disabled = false; }
	}; dialog.showModal();
}

// Watch time already exists per account in the activity snapshot. It is shown
// here so an administrator can see who is heavy, who is near a daily limit and
// who has gone quiet without opening the Activity page.
let usageByPerson = new Map();
function formatWatched(seconds) {
	const total = Math.max(0, Math.floor(Number(seconds) || 0));
	const hours = Math.floor(total / 3600), minutes = Math.round((total % 3600) / 60);
	if (hours && minutes) return hours + 'h ' + minutes + 'm';
	if (hours) return hours + 'h';
	if (minutes) return minutes + 'm';
	return total > 0 ? '<1m' : '0m';
}
async function loadUsage() {
	try {
		const response = await fetch('/api/activity', { cache: 'no-store' });
		if (!response.ok) return new Map();
		const data = await response.json(), map = new Map();
		for (const user of data?.viewing?.users || []) {
			if (!user || typeof user !== 'object') continue;
			if (user.id) map.set(String(user.id).toLowerCase(), user);
			if (user.name) map.set('email:' + String(user.name).toLowerCase(), user);
		}
		return map;
	} catch { return new Map(); }
}
function usageFor(person) {
	return usageByPerson.get(String(person.id || '').toLowerCase())
		|| usageByPerson.get('email:' + String(person.email || '').toLowerCase()) || null;
}
function watchedLine(person) {
	const usage = usageFor(person);
	if (!usage) return null;
	const bits = [];
	const total = Number(usage.seconds);
	if (Number.isFinite(total) && total > 0) bits.push(formatWatched(total) + ' total');
	const today = Number(usage.dailySeconds);
	if (Number.isFinite(today)) {
		const limit = Number(usage.dailyLimitSeconds);
		bits.push(formatWatched(today) + ' today' + (Number.isFinite(limit) && limit > 0 ? ' of ' + formatWatched(limit) : ''));
	}
	return bits.length ? 'Watched ' + bits.join(' · ') : null;
}
async function loadPeople(directory) {
	try {
		peopleDirectory = directory || await authRequest('/api/people');
		usageByPerson = await loadUsage();
		const host = document.querySelector('#webPeople'); host.replaceChildren();
		const rank = { pending: 0, expired: 1, approved: 2, revoked: 3 };
		const mode = document.querySelector('#accountSort')?.value || 'status';
		const watched = person => { const usage = usageFor(person); return usage ? (Number(usage.dailySeconds) || Number(usage.seconds) || 0) : -1; };
		const seen = person => { const usage = usageFor(person); const value = Number(usage?.lastLogin); return Number.isFinite(value) ? value : 0; };
		const order = {
			status: (a, b) => (rank[accessState(a)] ?? 4) - (rank[accessState(b)] ?? 4) || personIdentity(a).localeCompare(personIdentity(b)),
			name: (a, b) => personIdentity(a).localeCompare(personIdentity(b)),
			usage: (a, b) => watched(b) - watched(a) || personIdentity(a).localeCompare(personIdentity(b)),
			seen: (a, b) => seen(b) - seen(a) || personIdentity(a).localeCompare(personIdentity(b))
		}[mode] || ((a, b) => personIdentity(a).localeCompare(personIdentity(b)));
		for (const person of [...peopleDirectory.people].sort(order)) {
			const row = peopleElement('article', null, 'access-row');
			const linked = accountDevices(person, true), state = accessState(person);
			row.dataset.accessSearch = [personIdentity(person), ...linked.map(device => device.name)].join(' ').toLowerCase(); row.dataset.accountStatus = state;
			const identity = peopleElement('div', null, 'access-identity'); identity.append(peopleElement('h3', personIdentity(person)));
			const count = accountDevices(person).length, browsers = peopleDirectory.localBrowsers.filter(b => b.personId === person.id).length;
			identity.append(peopleElement('p', `${count} linked ${count === 1 ? 'device' : 'devices'}${browsers ? ` · ${browsers} home ${browsers === 1 ? 'browser' : 'browsers'}` : ''}`, 'auth-note'));
			identity.append(peopleElement('p', accessExpiryLabel(person.expiry, person.expired), 'auth-note account-expiry' + (person.expired ? ' expired' : '')));
			identity.append(peopleElement('p', capabilitySummary(person.capabilities), 'auth-note account-capabilities'));
			if (person.status === 'approved' && person.approvalEmailStatus === 'failed') identity.append(peopleElement('p', 'Approval email needs retrying', 'access-warning'));
			const watchedText = watchedLine(person);
			if (watchedText) identity.append(peopleElement('p', watchedText, 'auth-note account-usage'));
			row.append(identity, peopleElement('span', state === 'expired' ? 'Expired' : peopleStatus(person), 'access-badge ' + state), peopleButton(person.status === 'pending' ? 'Review request' : 'Manage', () => managePerson(person), person.status === 'pending'));
			if (linked.length) {
				const list = peopleElement('div', null, 'account-devices');
				for (const device of linked) {
					const item = peopleElement('div', null, 'account-device'); item.dataset.linkedDevice = device.id;
					const platform = devicePlatformLabel(device);
					item.append(peopleElement('span', device.name + (platform ? ' · ' + platform : ''), 'account-device-name'), peopleElement('span', device.status === 'pending' ? 'Awaiting approval' : device.status === 'declined' ? 'Declined' : device.role === 'admin' ? 'Administrator' : 'Viewer', 'access-badge ' + device.status), linkedDeviceButton(device)); list.append(item);
				}
				row.append(list);
			}
			host.append(row);
		}
		const browsers = document.querySelector('#homeBrowsers'); browsers.replaceChildren();
		for (const browser of [...peopleDirectory.localBrowsers].sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))) {
			const person = peopleDirectory.people.find(p => p.id === browser.personId);
			const row = peopleElement('article', null, 'access-row'); row.dataset.accessSearch = `${browser.name} ${personIdentity(person)}`.toLowerCase();
			const identity = peopleElement('div', null, 'access-identity'); identity.append(peopleElement('h3', browser.name), peopleElement('p', personIdentity(person) || 'Shared Home favourites', 'auth-note'));
			if (browser.lastSeen) identity.append(peopleElement('p', 'Last seen ' + new Date(browser.lastSeen).toLocaleString(), 'auth-note'));
			row.append(identity, peopleElement('span', 'No sign-in needed at home', 'access-badge'), peopleButton('Manage', () => manageHomeBrowser(browser))); browsers.append(row);
		}
		updateAccessSummary('accounts', peopleDirectory.people.filter(p => p.status === 'pending').length);
		const expiredCount = peopleDirectory.people.filter(p => p.expired).length;
		const expiredBadge = document.querySelector('#expiredCount');
		if (expiredBadge) { expiredBadge.textContent = expiredCount + ' expired'; expiredBadge.hidden = !expiredCount; }
		document.querySelector('#peopleMessage').textContent = '';
		filterAccessRows();
	} catch (error) { document.querySelector('#peopleMessage').textContent = error.message; }
}
