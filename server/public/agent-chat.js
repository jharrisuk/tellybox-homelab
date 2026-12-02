// Shared chat engine for /agent and the webchat popup.
//
// The full page and the panel must not drift: both mount this engine with their
// own elements, so streaming, markdown, tool chips, approvals, reconnects and
// the boot states live in one place. Exposed as window.TellyboxChat.
(() => {
	'use strict';

	function create(config) {
		const log = config.log;
		let empty = config.empty || null;
		const form = config.form;
		const input = config.input;
		const send = config.send;
		const stop = config.stop || null;
		const retry = config.retry || null;
		const statusLine = config.status;
		const who = config.who || null;
		const onState = typeof config.onState === 'function' ? config.onState : () => {};
		const welcome = log ? log.innerHTML : '';

		let sessionID = null;
		let source = null;
		let current = null;
		let currentRaw = '';
		let renderTimer = null;
		let hydrated = false;
		let needsHydrate = false;
		// Incremented by reset(). In-flight reads from the previous chat must not
		// repopulate the new one or resurrect a forgotten session id.
		let generation = 0;

		function setStatus(text, tone = '') {
			if (!statusLine) return;
			statusLine.textContent = text || '';
			if (tone) statusLine.dataset.tone = tone;
			else delete statusLine.dataset.tone;
		}

		function setWho(text, tone = '') {
			if (!who) return;
			who.textContent = text;
			if (tone) who.dataset.tone = tone;
			else delete who.dataset.tone;
		}

		function busy(on) {
			if (send) send.disabled = on;
			if (stop) stop.hidden = !on;
		}

		function scroll() {
			if (log) log.scrollTop = log.scrollHeight;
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

		function renderMarkdown(text) {
			const renderer = window.TellyboxMarkdown?.renderMarkdown;
			return typeof renderer === 'function' ? renderer(text) : document.createTextNode(text);
		}

		function flushRender() {
			renderTimer = null;
			if (!current) return;
			current.replaceChildren(renderMarkdown(currentRaw));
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
			// reset() bumps the generation. A read that started in the previous
			// chat must not repaint the new one, so recheck after every await.
			const gen = generation;
			try {
				const response = await fetch('/api/agent/messages', { cache: 'no-store' });
				if (gen !== generation) return;
				if (!response.ok) return;
				const data = await response.json().catch(() => null);
				if (gen !== generation) return;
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
					node.replaceChildren(renderMarkdown(text));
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
					// One quiet status line while tools run; no per-tool chips.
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
			// A closed stream can still deliver queued callbacks. reset() bumps
			// the generation, so each callback ignores itself if the chat it was
			// opened for is gone.
			const gen = generation;
			source = new EventSource('/api/agent/events');
			source.addEventListener('open', () => {
				if (gen !== generation) return;
				if (send && send.disabled) setStatus('Working…');
				if (sessionID && (!hydrated || needsHydrate)) {
					needsHydrate = false;
					rehydrate();
				}
			});
			source.addEventListener('agent', event => {
				if (gen !== generation) return;
				let payload;
				try { payload = JSON.parse(event.data); } catch { return; }
				handle(payload);
			});
			source.addEventListener('error', () => {
				if (gen !== generation) return;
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
			const gen = generation;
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
				if (gen !== generation) return;
				const data = await response.json().catch(() => ({}));
				// reset() may have run while the JSON was decoding; do not adopt
				// the old session or reopen its stream.
				if (gen !== generation) return;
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

		if (stop) {
			stop.addEventListener('click', async () => {
				// Only claim the answer stopped after the server confirms it. A
				// failed stop must leave the composer locked, because the run may
				// still be going.
				stop.disabled = true;
				try {
					const response = await fetch('/api/agent/stop', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: '{}'
					});
					const data = await response.json().catch(() => ({}));
					if (response.ok) {
						busy(false);
						setStatus('Stopped.', 'ok');
					} else if (response.status === 409) {
						busy(false);
						setStatus('Nothing is running.');
					} else {
						setStatus(data.error || 'Could not stop the answer.', 'error');
					}
				} catch {
					setStatus('Could not reach Tellybox.', 'error');
				} finally {
					stop.disabled = false;
				}
			});
		}

		input.addEventListener('keydown', event => {
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				form.requestSubmit();
			}
		});

		if (retry) retry.addEventListener('click', () => boot());

		async function boot() {
			if (retry) retry.hidden = true;
			// reset() bumps the generation and calls boot() again. An older boot
			// must not overwrite the new chat's who/status/busy/session state,
			// so recheck after the fetch and after the body is decoded.
			const gen = generation;
			try {
				const response = await fetch('/api/agent/state', { cache: 'no-store' });
				if (gen !== generation) return;
				if (response.status === 401) { location.href = '/login'; return; }
				const state = await response.json().catch(() => null);
				if (gen !== generation) return;
				if (!response.ok || !state) {
					setWho('Unavailable', 'down');
					setStatus('Could not read the assistant state.', 'error');
					busy(true);
					onState(null);
					return;
				}
				const available = Boolean(state.available);
				onState(state);

				if (!state.enabled) {
					setWho('Switched off', 'off');
					setStatus(state.killSwitch || state.envDisabled
						? 'The assistant is disabled by the kill switch.'
						: state.role === 'admin'
							? 'The assistant is switched off. Turn it on in Assistant settings.'
							: 'The assistant is switched off. Ask an administrator to turn it on.', '');
					busy(true);
					return;
				}
				if (!available) {
					setWho('Offline', 'down');
					setStatus('The assistant is not responding. Check the runtime, then try again.', 'error');
					busy(true);
					if (retry) retry.hidden = false;
					return;
				}

				setWho(state.role === 'admin' ? 'Administrator' : 'Read-only', 'ok');
				setStatus('');
				busy(false);
				if (state.sessionID) {
					sessionID = state.sessionID;
					listen();
				}
			} catch {
				// A late failure from a boot that reset() has already superseded
				// must not paint an error over the new chat.
				if (gen !== generation) return;
				setWho('Unavailable', 'down');
				setStatus('Could not reach Tellybox.', 'error');
				busy(true);
				if (retry) retry.hidden = false;
				onState(null);
			}
		}

		// Start a fresh chat in the UI after POST /api/agent/new forgot the
		// session on the server.
		function reset() {
			generation += 1;
			if (source) { source.close(); source = null; }
			if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
			sessionID = null;
			current = null;
			currentRaw = '';
			hydrated = false;
			needsHydrate = false;
			if (log) {
				log.innerHTML = welcome;
				empty = log.querySelector('.agent-empty');
			}
			busy(false);
			setStatus('');
			if (input) { input.value = ''; input.focus(); }
			// Re-read the state so a switched-off agent leaves the composer
			// disabled and the header honest after New chat.
			boot();
		}

		return { boot, reset, focus: () => input?.focus(), status: setStatus };
	}

	window.TellyboxChat = { create };
})();
