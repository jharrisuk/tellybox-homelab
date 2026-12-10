// Minimal client for the OpenCode V2 HTTP API.
//
// Shapes are taken from https://opencode.ai/docs/openapi.json (checked
// 2026-11-28). Responses are wrapped in `{ data }` by V2, and a permission
// reply carries `{ decision }`, not `{ reply }`.
//
// Auth is HTTP Basic: username `opencode`, password from OPENCODE_PASSWORD.

export function createAgentClient({ url, password, timeout = 90_000 }) {
	const base = String(url || 'http://127.0.0.1:49374').replace(/\/+$/, '');
	const auth = 'Basic ' + Buffer.from(`opencode:${password || ''}`).toString('base64');

	async function call(method, route, body, signal) {
		const response = await fetch(base + route, {
			method,
			headers: {
				Authorization: auth,
				...(body === undefined ? {} : { 'Content-Type': 'application/json' })
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: signal || AbortSignal.timeout(timeout),
			redirect: 'error'
		});
		if (!response.ok) {
			// Do not surface the upstream body: it can contain provider or path
			// details. The caller maps this to its own message.
			try { await response.body?.cancel(); } catch { /* ignore */ }
			throw Object.assign(new Error(`OpenCode returned ${response.status}`), { status: response.status });
		}
		const text = await response.text();
		return text.trim() ? JSON.parse(text) : null;
	}

	function data(result) {
		return result && typeof result === 'object' && 'data' in result ? result.data : result;
	}

	return {
		// POST /api/session { agent, location: { directory }, permissions?, title? }
		async create({ agent, directory, permissions, title }) {
			return data(await call('POST', '/api/session', {
				agent,
				location: { directory },
				...(permissions ? { permissions } : {}),
				...(title ? { title } : {})
			}));
		},
		// GET /api/session/{id} -> { data: { cost, ... } }
		async session(sessionID) {
			return data(await call('GET', `/api/session/${encodeURIComponent(sessionID)}`));
		},
		// POST /api/session/{id}/prompt { text }
		async prompt(sessionID, text) {
			return data(await call('POST', `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text }));
		},
		// POST /api/session/{id}/interrupt
		async interrupt(sessionID) {
			return call('POST', `/api/session/${encodeURIComponent(sessionID)}/interrupt`);
		},
		// POST /api/session/{id}/permission/{requestID}/reply { decision }
		async reply(sessionID, requestID, decision) {
			return call('POST', `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`, { decision });
		},
		// GET /api/session/{id}/message -> { data: [...], cursor }
		async messages(sessionID) {
			return call('GET', `/api/session/${encodeURIComponent(sessionID)}/message`);
		},
		// GET /api/model?location[directory]=... -> { data: [...] }
		async models(directory, signal) {
			const query = directory ? '?location[directory]=' + encodeURIComponent(directory) : '';
			return data(await call('GET', '/api/model' + query, undefined, signal));
		},
		async providers(directory, signal) {
			const query = directory ? '?location[directory]=' + encodeURIComponent(directory) : '';
			return data(await call('GET', '/api/provider' + query, undefined, signal));
		},
		// GET /api/integration/{id} -> { data: { connections: [...] } }
		// A configured env key or saved key appears as a connection. This is the
		// honest readiness signal: /api/provider is empty even when a model works.
		async integration(id, directory, signal) {
			const query = directory ? '?location[directory]=' + encodeURIComponent(directory) : '';
			return data(await call('GET', '/api/integration/' + encodeURIComponent(id) + query, undefined, signal));
		},
		// GET /api/event?types=...  (SSE; caller owns the AbortSignal)
		events(types, signal) {
			// `types` is an array in the V2 contract; repeat the parameter rather
			// than joining it into one comma-separated value.
			const query = types?.length ? '?' + types.map(type => 'types=' + encodeURIComponent(type)).join('&') : '';
			return fetch(`${base}/api/event${query}`, {
				headers: { Authorization: auth, Accept: 'text/event-stream' },
				signal,
				redirect: 'error'
			});
		},
		info(signal) {
			return call('GET', '/api/info', undefined, signal || AbortSignal.timeout(5_000));
		}
	};
}
