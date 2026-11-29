(() => {
	'use strict';
	const log = document.getElementById('log');
	const empty = document.getElementById('empty');
	const statusLine = document.getElementById('status');
	const form = document.getElementById('composer');
	const input = document.getElementById('text');
	const send = document.getElementById('send');
	const stop = document.getElementById('stop');
	const retry = document.getElementById('retry');
	const who = document.getElementById('who');
	const settingsLink = document.getElementById('settingsLink');

	let sessionID = null;
	let source = null;
	let current = null;
	let currentRaw = '';
	let renderTimer = null;
	let role = 'viewer';
	let hydrated = false;
	let needsHydrate = false;

	function setStatus(text, tone = '') {
		statusLine.textContent = text || '';
		if (tone) statusLine.dataset.tone = tone;
		else delete statusLine.dataset.tone;
	}

	function setWho(text, tone = '') {
		who.textContent = text;
		if (tone) who.dataset.tone = tone;
		else delete who.dataset.tone;
	}

	function busy(on) {
		send.disabled = on;
		stop.hidden = !on;
	}

	function scroll() {
		log.scrollTop = log.scrollHeight;
	}

	function clearEmpty() {
		if (empty && empty.parentNode) empty.remove();
	}

	function turn(kind, text) {
		clearEmpty();
		const node = document.createElement('div');
		node.className = 'turn ' + kind;
		node.textContent = text;
		log.appendChild(node);
		scroll();
		return node;
	}

	function flushRender() {
		renderTimer = null;
		if (!current) return;
		const renderer = window.TellyboxMarkdown?.renderMarkdown;
		if (typeof renderer === 'function') current.replaceChildren(renderer(currentRaw));
		else current.textContent = currentRaw;
		scroll();
	}

	function scheduleRender() {
		if (renderTimer) return;
		renderTimer = setTimeout(flushRender, 100);
	}

	function finishRender() {
		if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
		flushRender();
		current = null;
		currentRaw = '';
	}

	function appendDelta(text) {
		if (!text) return;
		if (!current) current = turn('assistant', '');
		currentRaw += text;
		scheduleRender();
		scroll();
	}

	async function rehydrate() {
		try {
			const response = await fetch('/api/agent/messages', { cache: 'no-store' });
			if (!response.ok) return;
			const data = await response.json().catch(() => null);
			const messages = Array.isArray(data?.messages) ? data.messages : [];
			if (!messages.length) return;
			if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
			current = null;
			currentRaw = '';
			log.replaceChildren();
			for (const message of messages) {
				if (message?.type === 'user' && typeof message.text === 'string') {
					turn('user', message.text);
					continue;
				}
				if (message?.type !== 'assistant' || !Array.isArray(message.content)) continue;
				const text = message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
				if (!text) continue;
				const node = turn('assistant', '');
				const renderer = window.TellyboxMarkdown?.renderMarkdown;
				node.replaceChildren(typeof renderer === 'function' ? renderer(text) : document.createTextNode(text));
			}
			hydrated = true;
			scroll();
		} catch { /* history is best-effort */ }
	}

	function toolLabel(data) {
		const name = String(data?.name || data?.tool || '');
		if (name.startsWith('tellybox_')) return 'Checking Tellybox…';
		const input = data && typeof data.input === 'object' && data.input ? data.input : {};
		if (input.command) return 'Running a command…';
		if (input.filePath || input.path) return 'Reading a file…';
		if (input.pattern || input.query) return 'Searching the files…';
		if (input.url) return 'Checking a link…';
		return 'Checking Tellybox…';
	}

	function permissionCard(id, action, resources) {
		clearEmpty();
		const node = document.createElement('div');
		node.className = 'turn permission';
		const title = document.createElement('strong');
		title.textContent = 'Approval needed';
		const detail = document.createElement('p');
		const list = Array.isArray(resources) ? resources.join(', ') : '';
		detail.textContent = `${action || 'An action'}${list ? ': ' + list : ''}`;
		const buttons = document.createElement('div');
		buttons.className = 'permission-buttons';
		for (const [label, decision] of [['Allow once', 'once'], ['Always', 'always'], ['Reject', 'reject']]) {
			const button = document.createElement('button');
			button.type = 'button';
			button.textContent = label;
			button.addEventListener('click', () => replyTo(id, decision, node));
			buttons.appendChild(button);
		}
		node.append(title, detail, buttons);
		log.appendChild(node);
		scroll();
	}

	async function replyTo(id, decision, node) {
		node.remove();
		setStatus('Sending your decision…');
		try {
			const response = await fetch('/api/agent/permission', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ sessionID, requestID: id, decision })
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok) setStatus(data.error || 'Could not send the decision.', 'error');
			else setStatus('Decision sent.', 'ok');
		} catch {
			setStatus('Could not reach Tellybox.', 'error');
		}
	}

	function handle(payload) {
		const data = payload.data || {};
		switch (payload.type) {
			case 'session.text.delta':
				appendDelta(data.delta || '');
				break;
			case 'session.text.ended':
				finishRender();
				break;
			case 'session.tool.called':
				setStatus('Checking that for you…');
				break;
			case 'session.tool.success':
			case 'session.tool.failed':
				break;
			case 'session.execution.succeeded':
				busy(false);
				finishRender();
				setStatus('Done.', 'ok');
				break;
			case 'session.execution.failed':
				busy(false);
				finishRender();
				setStatus('The run failed. Try again, or ask an administrator.', 'error');
				break;
			case 'session.idle':
				busy(false);
				finishRender();
				setStatus('');
				break;
			case 'permission.asked':
				permissionCard(data.id, data.action, data.resources);
				break;
			case 'error':
				setStatus(data.message || 'The connection stopped.', 'error');
				break;
		}
	}

	function listen() {
		if (!sessionID) return;
		if (source) {
			source.close();
			source = null;
		}
		source = new EventSource('/api/agent/events');
		source.addEventListener('open', () => {
			if (send.disabled) setStatus('Working…');
			if (sessionID && (!hydrated || needsHydrate)) {
				needsHydrate = false;
				rehydrate();
			}
		});
		source.addEventListener('agent', event => {
			let payload;
			try { payload = JSON.parse(event.data); } catch { return; }
			handle(payload);
		});
		source.addEventListener('error', () => {
			// EventSource retries automatically. Keep the UI honest and start a
			// fresh assistant bubble so a resumed answer is not appended to a
			// partial one.
			if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
			current = null;
			currentRaw = '';
			needsHydrate = true;
			if (sessionID) setStatus('Reconnecting…');
		});
	}

	form.addEventListener('submit', async event => {
		event.preventDefault();
		const text = input.value.trim();
		if (!text) return;
		turn('user', text);
		input.value = '';
		busy(true);
		finishRender();
		setStatus('Checking the server…');
		try {
			const response = await fetch('/api/agent/ask', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ text })
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok) {
				turn('error', data.error || 'Could not ask right now.');
				busy(false);
				setStatus('', '');
				return;
			}
			sessionID = data.sessionID;
			listen();
		} catch {
			turn('error', 'Could not reach Tellybox.');
			busy(false);
			setStatus('', '');
		}
	});

	stop.addEventListener('click', async () => {
		try {
			await fetch('/api/agent/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
		} catch { /* the stream will settle */ }
		busy(false);
		setStatus('Stopped.', 'ok');
	});

	input.addEventListener('keydown', event => {
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			form.requestSubmit();
		}
	});

	retry.addEventListener('click', () => boot());

	async function boot() {
		retry.hidden = true;
		try {
			const response = await fetch('/api/agent/state', { cache: 'no-store' });
			if (response.status === 401) { location.href = '/login'; return; }
			const state = await response.json().catch(() => null);
			if (!response.ok || !state) {
				setWho('Unavailable', 'down');
				setStatus('Could not read the assistant state.', 'error');
				busy(true);
				return;
			}
			role = state.role;
			const available = Boolean(state.available);
			settingsLink.hidden = !(role === 'admin');
			who.title = `Agent: ${state.agent || role}`;

			if (!state.enabled) {
				setWho('Switched off', 'off');
				setStatus(state.killSwitch || state.envDisabled
					? 'The assistant is disabled by the kill switch.'
					: role === 'admin'
						? 'The assistant is switched off. Turn it on in Assistant settings.'
						: 'The assistant is switched off. Ask an administrator to turn it on.', '');
				busy(true);
				return;
			}
			if (!available) {
				setWho('Offline', 'down');
				setStatus('The assistant is not responding. Check the runtime, then try again.', 'error');
				busy(true);
				retry.hidden = false;
				return;
			}

			setWho(role === 'admin' ? 'Administrator' : 'Read-only', 'ok');
			setStatus('');
			busy(false);
			if (state.sessionID) {
				sessionID = state.sessionID;
				listen();
			}
		} catch {
			setWho('Unavailable', 'down');
			setStatus('Could not reach Tellybox.', 'error');
			busy(true);
			retry.hidden = false;
		}
	}

	boot();
})();
