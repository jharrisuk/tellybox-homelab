// Webchat popup for Tellybox. Loaded lazily by navigation.js; the full page
// (/agent) stays the fallback. Exposes window.TellyboxPopup.open(launcher).
(() => {
	'use strict';
	const VERSION = '20261130a';
	let panel = null;
	let chat = null;
	let launcher = null;
	let lastFocus = null;
	let historyOpen = false;
	let transcriptOpen = false;
	let backgroundNodes = [];

	const el = (tag, className, text) => {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};

	function build() {
		panel = el('div', 'agent-popup');
		panel.id = 'agentPopup';
		panel.setAttribute('role', 'dialog');
		panel.setAttribute('aria-modal', 'true');
		panel.setAttribute('aria-label', 'Ask Tellybox');
		panel.hidden = true;

		const head = el('div', 'agent-popup-head');
		const title = el('span', 'agent-popup-title', 'Ask Tellybox');
		const who = el('span', 'agent-who', 'Checking...');
		who.id = 'apWho';
		const tools = el('div', 'agent-popup-tools');
		const newChat = el('button', 'agent-popup-tool', 'New');
		newChat.type = 'button';
		newChat.id = 'apNew';
		newChat.title = 'Start a new chat';
		const history = el('button', 'agent-popup-tool', 'History');
		history.type = 'button';
		history.id = 'apHistory';
		history.setAttribute('aria-expanded', 'false');
		const full = el('a', 'agent-popup-tool', 'Full page');
		full.id = 'apFull';
		full.href = '/agent';
		const close = el('button', 'agent-popup-close', '×');
		close.type = 'button';
		close.id = 'apClose';
		close.setAttribute('aria-label', 'Close the assistant');
		tools.append(newChat, history, full, close);
		head.append(title, who, tools);

		const historyPanel = el('div', 'agent-popup-history');
		historyPanel.id = 'apHistoryPanel';
		historyPanel.hidden = true;
		const historyHead = el('div', 'agent-popup-subhead');
		const back = el('button', 'agent-popup-back', '← Back');
		back.type = 'button';
		back.id = 'apBack';
		historyHead.append(back, el('span', '', 'Earlier chats'));
		const historyList = el('div', 'agent-popup-history-list');
		historyList.id = 'apHistoryList';
		historyPanel.append(historyHead, historyList);

		const body = el('div', 'agent-popup-body');
		body.id = 'apChat';
		const log = el('div', 'agent-log');
		log.id = 'apLog';
		log.setAttribute('role', 'log');
		log.setAttribute('aria-live', 'polite');
		const empty = el('div', 'agent-empty');
		empty.id = 'apEmpty';
		empty.append(el('p', '', 'Ask about playback, downloads, channels or an error.'));
		log.append(empty);
		const form = el('form', 'agent-composer');
		form.id = 'apForm';
		const label = el('label', 'sr-only', 'Your question');
		label.setAttribute('for', 'apText');
		const input = el('textarea');
		input.id = 'apText';
		input.rows = 2;
		input.maxLength = 2000;
		input.placeholder = 'Ask Tellybox...';
		input.autocomplete = 'off';
		input.required = true;
		const actions = el('div', 'agent-actions');
		const status = el('span', 'agent-status');
		status.id = 'apStatus';
		status.setAttribute('role', 'status');
		const stop = el('button', 'button secondary', 'Stop');
		stop.type = 'button';
		stop.id = 'apStop';
		stop.hidden = true;
		const send = el('button', 'button primary', 'Ask');
		send.type = 'submit';
		send.id = 'apSend';
		actions.append(status, stop, send);
		form.append(label, input, actions);
		body.append(log, form);

		const transcript = el('div', 'agent-popup-transcript');
		transcript.id = 'apTranscript';
		transcript.hidden = true;
		const transcriptHead = el('div', 'agent-popup-subhead');
		const tBack = el('button', 'agent-popup-back', '← Back');
		tBack.type = 'button';
		tBack.id = 'apTBack';
		const tTitle = el('span');
		tTitle.id = 'apTTitle';
		tTitle.textContent = 'Chat';
		transcriptHead.append(tBack, tTitle);
		const tLog = el('div', 'agent-log');
		tLog.id = 'apTLog';
		transcript.append(transcriptHead, tLog);

		panel.append(head, historyPanel, body, transcript);
		document.body.appendChild(panel);

		lastFocus = launcher;
		chat = window.TellyboxChat.create({
			log,
			empty,
			form,
			input,
			send,
			stop,
			status,
			who,
			onState(state) {
				if (!state) return;
				if (state.enabled === false) who.textContent = 'Switched off';
				else if (state.available === false) who.textContent = 'Offline';
				else who.textContent = state.role === 'admin' ? 'Administrator' : 'Read-only';
			}
		});

		close.addEventListener('click', hide);
		newChat.addEventListener('click', newChatNow);
		history.addEventListener('click', toggleHistory);
		back.addEventListener('click', closeHistory);
		tBack.addEventListener('click', closeTranscript);
		document.addEventListener('keydown', onKey, true);
		panel.addEventListener('click', event => { if (event.target === panel) hide(); });
		window.addEventListener('resize', () => { if (!panel.hidden) clamp(); });
	}

	function onKey(event) {
		if (!panel || panel.hidden) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			hide();
			return;
		}
		if (event.key !== 'Tab') return;
		const focusable = [...panel.querySelectorAll('a[href], button:not([hidden]), textarea, [tabindex]:not([tabindex="-1"])')]
			.filter(node => node.offsetParent !== null && !node.disabled);
		if (!focusable.length) return;
		const first = focusable[0], last = focusable[focusable.length - 1];
		if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
		else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
	}

	function clamp() {
		// Mobile bottom-sheet sizing is handled in CSS; keep the panel in view.
		const rect = panel.getBoundingClientRect();
		if (rect.bottom > window.innerHeight) panel.style.bottom = '8px';
	}

	function showHistory(on) {
		historyOpen = on;
		document.getElementById('apHistoryPanel').hidden = !on;
		document.getElementById('apChat').hidden = on || transcriptOpen;
		document.getElementById('apHistory').setAttribute('aria-expanded', String(on));
	}

	function showTranscript(on) {
		transcriptOpen = on;
		document.getElementById('apTranscript').hidden = !on;
		document.getElementById('apChat').hidden = on || historyOpen;
		document.getElementById('apHistoryPanel').hidden = on || !historyOpen;
	}

	async function toggleHistory() {
		if (historyOpen && !transcriptOpen) { closeHistory(); return; }
		if (transcriptOpen) { closeTranscript(); return; }
		showHistory(true);
		const list = document.getElementById('apHistoryList');
		list.replaceChildren(el('p', 'agent-popup-note', 'Loading your conversations...'));
		try {
			const response = await fetch('/api/agent/history', { cache: 'no-store' });
			const data = await response.json().catch(() => null);
			if (!response.ok) throw new Error(data?.error || 'Could not read history.');
			const rows = Array.isArray(data?.sessions) ? data.sessions : [];
			list.replaceChildren();
			if (!rows.length) { list.append(el('p', 'agent-popup-note', 'No earlier chats yet.')); return; }
			for (const row of rows) {
				const item = el('button', 'agent-popup-history-item');
				item.type = 'button';
				const when = row.updated ? new Date(row.updated).toLocaleString() : '';
				item.append(el('strong', '', row.title || 'Chat'), el('small', '', when));
				item.addEventListener('click', () => openTranscript(row));
				list.append(item);
			}
		} catch (error) {
			list.replaceChildren(el('p', 'agent-popup-note', error.message || 'Could not read history.'));
		}
	}

	function closeHistory() {
		showHistory(false);
		document.getElementById('apHistory').focus();
	}

	function closeTranscript() {
		showTranscript(false);
		document.getElementById('apBack').focus();
	}

	async function openTranscript(row) {
		showTranscript(true);
		document.getElementById('apTTitle').textContent = row.title || 'Chat';
		const log = document.getElementById('apTLog');
		log.replaceChildren(el('p', 'agent-popup-note', 'Loading your conversation...'));
		try {
			const response = await fetch('/api/agent/transcript?session=' + encodeURIComponent(row.id), { cache: 'no-store' });
			const data = await response.json().catch(() => null);
			if (!response.ok) throw new Error(data?.error || 'Could not read that chat.');
			const messages = Array.isArray(data?.messages) ? data.messages : [];
			log.replaceChildren();
			const renderer = window.TellyboxMarkdown?.renderMarkdown;
			for (const message of messages) {
				const node = el('div', 'turn ' + (message.role === 'user' ? 'user' : 'assistant'));
				if (message.role === 'assistant' && typeof renderer === 'function') node.append(renderer(message.text || ''));
				else node.textContent = message.text || '';
				log.append(node);
			}
			if (!messages.length) log.append(el('p', 'agent-popup-note', 'That chat is empty.'));
			log.scrollTop = 0;
		} catch (error) {
			log.replaceChildren(el('p', 'agent-popup-note', error.message || 'Could not read that chat.'));
		}
	}

	async function newChatNow() {
		try {
			const response = await fetch('/api/agent/new', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: '{}'
			});
			if (!response.ok) throw new Error('Could not start a new chat.');
			showHistory(false);
			showTranscript(false);
			chat.reset();
			document.getElementById('apText').focus();
		} catch (error) {
			const status = document.getElementById('apStatus');
			if (status) { status.textContent = error.message; status.dataset.tone = 'error'; }
		}
	}

	// Make the dialog genuinely modal where inert is supported. Only elements we
	// actually changed are recorded, so a background owner (the home footer)
	// keeps control of its own inert/aria-hidden state.
	function lockBackground() {
		backgroundNodes = [];
		if (typeof HTMLElement === 'undefined' || !('inert' in HTMLElement.prototype)) return;
		for (const node of [...document.body.children]) {
			if (node === panel) continue;
			if (node.inert || node.hasAttribute('aria-hidden')) continue;
			node.inert = true;
			node.setAttribute('aria-hidden', 'true');
			backgroundNodes.push(node);
		}
	}

	function unlockBackground() {
		for (const node of backgroundNodes) {
			node.inert = false;
			node.removeAttribute('aria-hidden');
		}
		backgroundNodes = [];
	}

	function show() {
		if (!panel) build();
		if (!panel.hidden) { document.getElementById('apText').focus(); return; }
		panel.hidden = false;
		document.body.classList.add('agent-popup-open');
		lockBackground();
		chat.boot();
		document.getElementById('apText').focus();
	}

	function hide() {
		if (!panel || panel.hidden) return;
		panel.hidden = true;
		document.body.classList.remove('agent-popup-open');
		showHistory(false);
		showTranscript(false);
		unlockBackground();
		if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
	}

	window.TellyboxPopup = {
		open(button) {
			launcher = button || null;
			show();
		},
		close: hide
	};
})();
