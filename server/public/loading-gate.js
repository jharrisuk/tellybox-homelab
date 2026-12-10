/* Tellybox loading gate (release 140).
 *
 * One schedule for every async surface, so a fast answer never flashes a
 * loading state and a slow one never looks frozen:
 *
 *   under 300 ms    show nothing at all
 *   300 ms to 2 s   the region's skeleton in its settled geometry, no words
 *   2 s to 10 s     skeleton plus one quiet label
 *   over 10 s       the label becomes an explanation with a retry
 *
 * The caller owns the DOM and passes a callback per phase. `root`, when given,
 * carries data-tb-loading="armed|skeleton|label|retry" so the shared stylesheet
 * can hide the armed surface in place instead of leaving a slot to collapse.
 * `busy` (default: root) is marked aria-busy for the life of the gate, and a
 * gate whose root was replaced by a newer surface abandons itself instead of
 * painting into a detached node.
 *
 * Dependency-free plain script: the browser loads it with <script defer>, and
 * server tests load the real source with fake timers.
 */
(function (global) {
	// The three thresholds are the product decision, not tuning knobs.
	const SKELETON_AFTER_MS = 300;
	const LABEL_AFTER_MS = 2000;
	const RETRY_AFTER_MS = 10000;
	// One vocabulary for the generic case; a surface with better words passes
	// its own label through handlers.label/retry.
	const LABEL = 'Still loading...';
	const EXPLANATION = 'Taking longer than expected.';

	// The ident's three dots. Android staggers the same three at 150 ms; the
	// stylesheet owns the timing so one class works everywhere.
	function loadingDots(document) {
		const host = document.createElement('span');
		host.className = 'loading-dots';
		host.setAttribute('aria-hidden', 'true');
		for (let index = 0; index < 3; index += 1) {
			const dot = document.createElement('span');
			dot.className = 'loading-dot';
			host.append(dot);
		}
		return host;
	}

	function armLoadingTimers(handlers) {
		const steps = handlers || {};
		const timers = [];
		let phase = 'idle';
		let finished = false;
		const attr = (node, name, value) => {
			if (!node) return;
			try {
				if (value === null) node.removeAttribute(name);
				else node.setAttribute(name, value);
			} catch { /* a stub node must not stop the clock */ }
		};
		const busyNode = steps.busy && typeof steps.busy.setAttribute === 'function'
			? steps.busy
			: (steps.root && typeof steps.root.setAttribute === 'function' ? steps.root : null);
		const mark = next => {
			phase = next;
			const root = steps.root;
			if (root && root.dataset) root.dataset.tbLoading = next;
		};
		const invoke = (name, value) => {
			const handler = steps[name];
			if (typeof handler !== 'function') return;
			try { handler(value); } catch { /* a broken paint must not stop the clock */ }
		};
		// A panel that a newer request replaced is not the viewer's surface any
		// more: never paint a label or a dead Try again into it.
		const detached = () => Boolean(steps.root && steps.root.isConnected === false);
		const stop = () => {
			finished = true;
			while (timers.length) clearTimeout(timers.pop());
			const root = steps.root;
			if (root && root.dataset) delete root.dataset.tbLoading;
			attr(busyNode, 'aria-busy', null);
		};
		const abandon = () => {
			if (finished) return;
			stop();
			phase = 'cancelled';
		};
		const arm = (delay, name, value) => {
			const timer = setTimeout(() => {
				if (finished) return;
				if (detached()) { abandon(); return; }
				mark(name);
				invoke(name, value);
			}, delay);
			// A pending label must never hold a page unload or a Node test open.
			if (timer && typeof timer.unref === 'function') timer.unref();
			timers.push(timer);
		};

		mark('armed');
		attr(busyNode, 'aria-busy', 'true');
		arm(SKELETON_AFTER_MS, 'skeleton');
		arm(LABEL_AFTER_MS, 'label', LABEL);
		arm(RETRY_AFTER_MS, 'retry', EXPLANATION);

		return {
			get phase() { return phase; },
			// The real content is on screen: stop the clock, keep the DOM.
			settle() {
				if (finished) return;
				stop();
				phase = 'settled';
				invoke('settle');
			},
			// The surface is going away (mode change, retry, unload).
			cancel() {
				if (finished) return;
				stop();
				phase = 'cancelled';
			}
		};
	}

	global.TellyboxLoading = {
		SKELETON_AFTER_MS,
		LABEL_AFTER_MS,
		RETRY_AFTER_MS,
		LABEL,
		EXPLANATION,
		loadingDots,
		armLoadingTimers
	};
})(typeof globalThis !== 'undefined' ? globalThis : this);
