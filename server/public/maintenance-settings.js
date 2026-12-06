/* Maintenance mode switch. Enabling disconnects viewers, so it confirms first
 * and names who is affected; the administrator session always bypasses
 * maintenance. The scope can only be chosen while maintenance is off. */
(() => {
	'use strict';
	const SCOPES = ['local', 'remote', 'both'];
	const state = document.querySelector('#maintenanceState');
	const stateTitle = document.querySelector('#maintenanceStateTitle');
	const stateDetail = document.querySelector('#maintenanceStateDetail');
	const scope = document.querySelector('#maintenanceScope');
	const scopeNote = document.querySelector('#maintenanceScopeNote');
	const toggle = document.querySelector('#maintenanceToggle');
	const message = document.querySelector('#maintenanceMessage');
	if (!state || !scope || !toggle) return;
	let current = { enabled: false, scope: 'both' };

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

	function render(next) {
		current = {
			enabled: next.enabled === true,
			scope: SCOPES.includes(next.scope) ? next.scope : 'both'
		};
		scope.value = current.scope;
		scope.disabled = current.enabled;
		if (current.enabled) {
			paintStatus('on', 'Maintenance on', `Blocking ${scopePhrase(current.scope)}.`);
		} else {
			paintStatus('off', 'Live', 'Everyone can watch.');
		}
		if (scopeNote) scopeNote.hidden = !current.enabled;
		toggle.textContent = current.enabled ? 'Turn off maintenance' : 'Turn on maintenance';
		toggle.classList.toggle('primary', !current.enabled);
		toggle.classList.toggle('secondary', current.enabled);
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
		toggle.disabled = true;
		if (message) message.textContent = '';
		try {
			const response = await fetch('/api/maintenance', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ enabled: next, scope: chosen })
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				throw Error(data.error || 'Could not change maintenance.');
			}
			render(await response.json());
			if (message) message.textContent = next
				? `Maintenance is on. ${disconnectLine(chosen)}`
				: 'Maintenance is off. Tellybox is available again.';
		} catch (error) {
			if (message) message.textContent = error.message;
		} finally {
			toggle.disabled = false;
		}
	};
	void load();
})();
