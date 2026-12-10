/* Maintenance mode switch. Enabling disconnects viewers, so it confirms first
 * and names who is affected; the administrator session always bypasses
 * maintenance. A lead time arms a visible warning window first, and a separate
 * Cancel action removes it without ever activating. The scope can only be
 * chosen while maintenance is off or still counting down. */
(() => {
	'use strict';
	const SCOPES = ['local', 'remote', 'both'];
	const LEADS = [0, 5, 10, 15, 30];
	const DEFAULT_MESSAGE = 'Tellybox is down for maintenance. It will be back shortly.';
	const state = document.querySelector('#maintenanceState');
	const stateTitle = document.querySelector('#maintenanceStateTitle');
	const stateDetail = document.querySelector('#maintenanceStateDetail');
	const scope = document.querySelector('#maintenanceScope');
	const scopeNote = document.querySelector('#maintenanceScopeNote');
	const lead = document.querySelector('#maintenanceLead');
	const customMessage = document.querySelector('#maintenanceCustomMessage');
	const countdown = document.querySelector('#maintenanceCountdown');
	const toggle = document.querySelector('#maintenanceToggle');
	const schedule = document.querySelector('#maintenanceSchedule');
	const cancel = document.querySelector('#maintenanceCancel');
	const message = document.querySelector('#maintenanceMessage');
	if (!state || !scope || !toggle) return;
	let current = { enabled: false, active: false, scope: 'both', startsAt: 0, message: '' };
	let tick = null;

	// The status card names the network; the confirmation names the people,
	// because "Show the maintenance page to people at home?" reads better than
	// "to the home network".
	const scopePhrase = value => value === 'local' ? 'the home network' : value === 'remote' ? 'remote viewers' : 'everyone';
	const audiencePhrase = value => value === 'local' ? 'people at home' : value === 'remote' ? 'remote viewers' : 'everyone';
	const disconnectLine = value => value === 'local'
		? 'Viewers at home have been disconnected.'
		: value === 'remote'
			? 'Remote viewers have been disconnected.'
			: 'Everyone has been disconnected.';

	function paintStatus(tone, title, detail) {
		state.dataset.tone = tone;
		if (stateTitle) stateTitle.textContent = title;
		if (stateDetail) {
			stateDetail.textContent = detail || '';
			stateDetail.hidden = !detail;
		}
	}

	function leadMinutes() {
		const value = Number(lead?.value);
		return Number.isFinite(value) && LEADS.includes(value) ? value : 10;
	}
	function minutesLeft() {
		return Math.max(0, Math.ceil((current.startsAt - Date.now()) / 60000));
	}
	function warning() {
		return current.enabled && current.startsAt > Date.now();
	}
	function minuteText(count) {
		return `${count} minute${count === 1 ? '' : 's'}`;
	}

	function render(next) {
		current = {
			enabled: next?.enabled === true,
			active: next?.active === true,
			scope: SCOPES.includes(next?.scope) ? next.scope : 'both',
			startsAt: Number(next?.startsAt) || 0,
			message: typeof next?.message === 'string' ? next.message : ''
		};
		// Only restore a genuinely custom message; the server's default is the
		// placeholder, and an off state must never overwrite a draft.
		if (customMessage && current.enabled && current.message && current.message !== DEFAULT_MESSAGE) {
			customMessage.value = current.message;
		}
		scope.value = current.scope;
		paint();
	}

	function paint() {
		const counting = warning();
		const active = current.enabled && !counting;
		scope.disabled = current.enabled;
		if (scopeNote) scopeNote.hidden = !current.enabled;

		if (counting) {
			const left = minutesLeft();
			paintStatus('warn', 'Maintenance scheduled', `Starts in ${minuteText(left)} for ${scopePhrase(current.scope)}.`);
			if (countdown) {
				countdown.hidden = false;
				countdown.textContent = `Maintenance starts in ${minuteText(left)}`;
			}
		} else if (active) {
			paintStatus('on', 'Maintenance on', `Blocking ${scopePhrase(current.scope)}.`);
			if (countdown) countdown.hidden = true;
		} else {
			paintStatus('off', 'Live', 'Everyone can watch.');
			if (countdown) countdown.hidden = true;
		}

		toggle.hidden = counting;
		toggle.textContent = active ? 'Turn off maintenance' : 'Turn on maintenance';
		toggle.classList.toggle('primary', !active);
		toggle.classList.toggle('secondary', active);

		if (schedule) {
			const minutes = leadMinutes();
			schedule.hidden = current.enabled || minutes <= 0;
			schedule.textContent = `Schedule in ${minutes} minutes`;
		}
		if (cancel) cancel.hidden = !counting;
		ensureTick(counting);
	}

	function ensureTick(counting) {
		if (counting) {
			if (tick === null) tick = setInterval(paint, 1000);
		} else if (tick !== null) {
			clearInterval(tick);
			tick = null;
		}
	}

	async function send(body) {
		toggle.disabled = true;
		if (schedule) schedule.disabled = true;
		if (cancel) cancel.disabled = true;
		try {
			const response = await fetch('/api/maintenance', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				throw Error(data.error || 'Could not change maintenance.');
			}
			const next = await response.json();
			render(next);
			return next;
		} catch (error) {
			if (message) message.textContent = error.message;
			return null;
		} finally {
			toggle.disabled = false;
			if (schedule) schedule.disabled = false;
			if (cancel) cancel.disabled = false;
		}
	}

	async function load() {
		try {
			const response = await fetch('/api/maintenance', { cache: 'no-store' });
			if (!response.ok) throw Error("Can't check maintenance status.");
			render(await response.json());
		} catch {
			paintStatus('unknown', "Can't check maintenance status.", '');
		}
	}

	toggle.onclick = async () => {
		const next = !current.enabled;
		const chosen = scope.value;
		if (next && !confirm(`Show the maintenance page to ${audiencePhrase(chosen)}? Watching stops until you turn it off.`)) return;
		if (message) message.textContent = '';
		const saved = await send({ enabled: next, scope: chosen, startsAt: 0, message: customMessage ? customMessage.value.trim() : '' });
		if (!saved) return;
		if (message) message.textContent = next
			? `Maintenance is on. ${disconnectLine(chosen)}`
			: 'Maintenance is off. Tellybox is available again.';
	};

	if (schedule) schedule.onclick = async () => {
		const minutes = leadMinutes();
		if (minutes <= 0) return;
		const chosen = scope.value;
		if (!confirm(`Warn ${audiencePhrase(chosen)} and start maintenance in ${minuteText(minutes)}?`)) return;
		if (message) message.textContent = '';
		const startsAt = Date.now() + minutes * 60000;
		const saved = await send({ enabled: true, scope: chosen, startsAt, message: customMessage ? customMessage.value.trim() : '' });
		if (saved && message) message.textContent = `Maintenance is scheduled. Viewers will be warned for ${minuteText(minutes)}.`;
	};

	if (cancel) cancel.onclick = async () => {
		if (message) message.textContent = '';
		const saved = await send({ enabled: false, scope: scope.value, startsAt: 0, message: customMessage ? customMessage.value.trim() : '' });
		if (saved && message) message.textContent = 'Maintenance cancelled. Tellybox is available again.';
	};

	if (lead) lead.onchange = paint;
	void load();
})();
