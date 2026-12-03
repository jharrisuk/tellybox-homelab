(() => {
	const header = document.querySelector('.topbar');
	const toggle = document.querySelector('#menuToggle');
	const panel = document.querySelector('#siteNavigation');
	if (!header || !toggle || !panel) return;

	// One canonical primary navigation for every page. The markup is repeated for
	// no-JS use; this keeps older pages in the same order and removes dynamic
	// library buttons that used to grow the bar without limit.
	const canonical = [
		['Home', '/', ''],
		['Discover', '/discover', ''],
		['Coming soon', '/coming-soon', 'nav-coming'],
		['Films', '/?view=movies', ''],
		['Series', '/?view=tvshows', ''],
		['Live TV', '/?view=livetv', ''],
		['24/7', '/?view=nonstop', ''],
		['Recordings', '/?view=recordings', ''],
		['Search', '/search', ''],
		['Activity', '/activity', ''],
	];
	const nav = panel.querySelector('nav');
	let activityEntry;
	if (nav) {
		const view = new URLSearchParams(location.search).get('view');
		const active = view === 'movies' ? '/?view=movies'
			: view === 'tvshows' ? '/?view=tvshows'
			: view === 'livetv' ? '/?view=livetv'
			: view === 'nonstop' ? '/?view=nonstop'
			: view === 'recordings' ? '/?view=recordings'
			: location.pathname === '/search' ? '/search'
			: location.pathname === '/activity' ? '/activity'
			: location.pathname === '/discover' ? '/discover'
			: location.pathname === '/coming-soon' ? '/coming-soon'
			: location.pathname === '/' ? '/' : '';
		const keep = new Set();
		for (const [label, href, extra] of canonical) {
			let link = [...nav.querySelectorAll('a.nav-item')].find(node => node.getAttribute('href') === href);
			if (!link && href === '/') link = nav.querySelector('[data-library="home"]');
			if (!link) {
				link = document.createElement('a');
				link.className = 'nav-item';
				link.href = href;
			}
			link.textContent = label;
			link.className = 'nav-item' + (extra ? ' ' + extra : '') + (href === active ? ' active' : '');
			if (href === active) link.setAttribute('aria-current', 'page');
			else link.removeAttribute('aria-current');
			if (href === '/activity') {
				link.hidden = true;
				activityEntry = link;
			}
			keep.add(link);
			nav.append(link);
		}
		for (const node of [...nav.children]) if (!keep.has(node)) node.remove();
	}

	const account = panel.querySelector('.account-actions');
	if (account) {
		for (const old of account.querySelectorAll('[data-watching-settings]')) old.remove();
	}
	// Keep one Settings destination on every page. Local/home viewers reach the
	// full Settings page; a signed-in remote viewer reaches their own Watching
	// settings, never the admin surface.
	const settingsLink = document.querySelector('#remoteSettings');
	if (settingsLink || activityEntry) {
		fetch('/api/auth/status', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
			.then(response => response.ok ? response.json() : null)
			.then(access => {
				if (!access) return;
				const atHome = Boolean(access.local || access.home);
				if (activityEntry) activityEntry.hidden = !(atHome || access.admin === true);
				if (!settingsLink) return;
				settingsLink.hidden = !(atHome || access.authenticated);
				settingsLink.textContent = 'Settings';
				if (atHome) settingsLink.href = access.local ? '/settings'
					: new URL('/settings', access.localPlayback?.origin || location.origin).href;
				else settingsLink.href = '/preferences.html';
			})
			.catch(() => {});
	}

	const mobile = matchMedia('(max-width: 1100px)');
	const routing = document.querySelector('#localRouting');
	const anchor = document.createComment('Streaming connection desktop position');
	if (routing) routing.before(anchor);
	function close(restoreFocus = false) {
		header.classList.remove('menu-open');
		toggle.setAttribute('aria-expanded', 'false');
		if (restoreFocus) toggle.focus();
	}
	function syncLayout() {
		const focusedInside = panel.contains(document.activeElement);
		close(mobile.matches && focusedInside);
		if (routing) {
			if (mobile.matches) panel.append(routing);
			else anchor.after(routing);
		}
	}
	toggle.onclick = () => {
		const open = toggle.getAttribute('aria-expanded') !== 'true';
		header.classList.toggle('menu-open', open);
		toggle.setAttribute('aria-expanded', String(open));
	};
	panel.addEventListener('click', event => {
		if (!mobile.matches) return;
		const selected = event.target.closest('nav a, nav button, .account-actions a, .account-actions button');
		if (selected) close(selected.tagName === 'BUTTON');
	});
	document.addEventListener('click', event => { if (!header.contains(event.target)) close(); });
	document.addEventListener('keydown', event => {
		if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') { event.preventDefault(); close(true); }
	});
	header.addEventListener('focusout', event => {
		if (event.relatedTarget && !header.contains(event.relatedTarget)) close();
	});
	mobile.addEventListener('change', syncLayout);
	syncLayout();

	// Shared chat launcher. It is hidden until /api/agent/state confirms the
	// assistant is enabled; `enabled` already folds in the kill switch and the
	// environment disable, so an off assistant removes the launcher for everyone.
	// Approved viewers get the same popup and send read-only prompts: the server's
	// family profile (restricted tools, limits, scrubbed output) protects them.
	// It is never added on the assistant, login or share pages. It opens the
	// webchat popup lazily; /agent remains the full-page fallback.
	function assistantLauncher() {
		if (!document.body || document.querySelector('.agent-launcher')) return;
		const path = location.pathname || '';
		if (/^\/(?:agent(?:\.html)?|login|share(?:-player)?(?:\.html)?|s|play|player|watch)(?:\/|$)/i.test(path)) return;
		const link = document.createElement('button');
		link.type = 'button';
		link.className = 'agent-launcher';
		link.hidden = true;
		link.setAttribute('aria-label', 'Ask Tellybox');
		link.title = 'Ask Tellybox';
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		svg.setAttribute('focusable', 'false');
		svg.setAttribute('fill', 'none');
		svg.setAttribute('stroke', 'currentColor');
		svg.setAttribute('stroke-width', '1.7');
		svg.setAttribute('stroke-linecap', 'round');
		svg.setAttribute('stroke-linejoin', 'round');
		const bubble = document.createElementNS(ns, 'path');
		bubble.setAttribute('d', 'M5 5.5A2.5 2.5 0 0 1 7.5 3h9A2.5 2.5 0 0 1 19 5.5v7a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.4A1 1 0 0 1 4 17.6V5.5Z');
		svg.appendChild(bubble);
		for (const x of [9, 12, 15]) {
			const dot = document.createElementNS(ns, 'circle');
			dot.setAttribute('cx', String(x));
			dot.setAttribute('cy', '9');
			dot.setAttribute('r', '0.9');
			dot.setAttribute('fill', 'currentColor');
			dot.setAttribute('stroke', 'none');
			svg.appendChild(dot);
		}
		link.appendChild(svg);
		link.addEventListener('click', () => openAssistant(link));
		document.body.appendChild(link);
		fetch('/api/agent/state', { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } })
			.then(response => response.ok ? response.json() : null)
			.then(state => { if (state) link.hidden = state.enabled !== true; })
			.catch(() => {});
	}

	// Load the popup on first use only. Any failure falls back to the full page.
	const POPUP_VERSION = '20261130a';
	function loadAsset(selector, create) {
		return new Promise((resolve, reject) => {
			const existing = document.querySelector(selector);
			if (existing) {
				if (existing.dataset.loaded === '1') resolve();
				else existing.addEventListener('load', () => resolve(), { once: true });
				return;
			}
			const node = create();
			node.addEventListener('load', () => { node.dataset.loaded = '1'; resolve(); }, { once: true });
			node.addEventListener('error', reject, { once: true });
			document.head.appendChild(node);
		});
	}
	async function openAssistant(button) {
		try {
			if (!window.TellyboxPopup) {
				await loadAsset('link[data-agent-popup]', () => {
					const link = document.createElement('link');
					link.rel = 'stylesheet';
					link.href = '/agent.css?v=' + POPUP_VERSION;
					link.dataset.agentPopup = '1';
					return link;
				});
				await loadAsset('script[data-agent-markdown]', () => {
					const script = document.createElement('script');
					script.src = '/agent-markdown.js?v=' + POPUP_VERSION;
					script.dataset.agentMarkdown = '1';
					return script;
				});
				await loadAsset('script[data-agent-chat]', () => {
					const script = document.createElement('script');
					script.src = '/agent-chat.js?v=' + POPUP_VERSION;
					script.dataset.agentChat = '1';
					return script;
				});
				await loadAsset('script[data-agent-popup]', () => {
					const script = document.createElement('script');
					script.src = '/agent-popup.js?v=' + POPUP_VERSION;
					script.dataset.agentPopup = '1';
					return script;
				});
			}
			window.TellyboxPopup.open(button);
		} catch {
			location.href = '/agent';
		}
	}
	assistantLauncher();
})();
