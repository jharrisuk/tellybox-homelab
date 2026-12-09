/* Per-browser "Ask if still watching" preference.
 *
 * The choice is Off, 2 hours, 3 hours or 4 hours and lives in localStorage
 * beside the other browser playback preferences. It is deliberately local:
 * there is no server default and no API call. A missing or unrecognised value
 * means the three-hour default, which is also what app.js assumes when it
 * creates a monitor for a new playback session. The select markup marks
 * 3 hours selected, so the first paint shows the real default rather than
 * Off; a saved Off/2/4-hour choice is applied when this deferred script
 * runs, which is the only flicker left. This module only keeps the settings
 * surfaces showing what the player will actually do.
 */
(() => {
	'use strict';
	const STORAGE_KEY = 'tellybox-still-watching';
	const DEFAULT_CHOICE = '3h';
	const LABELS = { off: 'Off', '2h': '2 hours', '3h': '3 hours', '4h': '4 hours' };
	const controls = Array.from(document.querySelectorAll('[data-still-watching]'));
	const states = Array.from(document.querySelectorAll('[data-still-watching-state]'));
	if (!controls.length) return;

	function known(value) {
		return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LABELS, value);
	}
	function storedChoice() {
		try {
			const value = localStorage.getItem(STORAGE_KEY);
			return known(value) ? value : DEFAULT_CHOICE;
		} catch { return DEFAULT_CHOICE; }
	}
	function hasOwnChoice() {
		try { return known(localStorage.getItem(STORAGE_KEY)); } catch { return false; }
	}
	function describe(choice, saved) {
		if (!saved) return `Default: ${LABELS[DEFAULT_CHOICE]} of healthy playback.`;
		if (choice === 'off') return 'Saved for this browser: playback is never interrupted.';
		return `Saved for this browser: asks after ${LABELS[choice]} of healthy playback.`;
	}
	function render() {
		const choice = storedChoice();
		const saved = hasOwnChoice();
		for (const control of controls) control.value = choice;
		for (const state of states) state.textContent = describe(choice, saved);
	}
	function store(choice) {
		if (!known(choice)) return;
		try { localStorage.setItem(STORAGE_KEY, choice); } catch { /* Private browsing can block storage. */ }
		render();
	}
	for (const control of controls) {
		control.value = storedChoice();
		control.onchange = () => store(control.value);
	}
	window.addEventListener('storage', event => { if (event.key === STORAGE_KEY) render(); });
	render();
	const root = typeof window !== 'undefined' ? window : globalThis;
	root.TellyboxStillWatchingSettings = {
		key: STORAGE_KEY,
		defaultChoice: DEFAULT_CHOICE,
		value: storedChoice,
		render
	};
})();
