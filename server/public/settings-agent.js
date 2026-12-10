(() => {
	'use strict';
	const box = document.getElementById('assistantSettings');
	if (!box) return;
	const message = document.getElementById('assistantMessage');
	const open = document.getElementById('openAssistant');
	const setup = document.getElementById('assistantSetupLink');
	if (setup) setup.href = 'http://' + location.hostname + ':8990/';

	function set(text, tone = '') {
		message.textContent = text;
		if (tone) message.dataset.tone = tone;
		else delete message.dataset.tone;
	}

	function render(state) {
		open.hidden = !state.enabled;
		if (state.killSwitch) set('Disabled by the kill switch.', 'error');
		else if (state.envDisabled) set('Disabled by AGENT_ENABLED=0.', 'error');
		else if (!state.enabled) set('Off. The assistant uses no model calls until it is enabled in HomeLab setup.');
		else if (!state.available) set('Enabled, but the OpenCode runtime is not responding.', 'error');
		else if (state.keyConfigured === false) set('Enabled and reachable, but the DeepSeek provider is not connected. Open HomeLab setup for details.', 'error');
		else set('Enabled and ready. Change it in HomeLab setup on port 8990; changes are audited.', 'ok');
	}

	async function load() {
		try {
			const response = await fetch('/api/agent/config', { cache: 'no-store' });
			const state = await response.json().catch(() => ({}));
			if (!response.ok) {
				set(state.error || 'Could not read the assistant state.', 'error');
				return;
			}
			render(state);
		} catch {
			set('Could not reach Tellybox.', 'error');
		}
	}

	load();
})();
