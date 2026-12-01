// Minimal MCP Streamable HTTP door for the typed Tellybox read tools.
//
// This route is registered BEFORE installAuth so the OpenCode runtime, which
// has no Tellybox browser session, can call it. It is guarded by a bearer token
// and a private-address check. Tellybox remains the only door: the OpenCode API
// and web UI are never published.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function sameSecret(expected, supplied) {
	const left = Buffer.from(String(expected || ''));
	const right = Buffer.from(String(supplied || ''));
	return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function privatePeer(req) {
	const address = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
	if (address === '::1' || address === '127.0.0.1') return true;
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
	if (!match) return address.startsWith('fe80:') || address.startsWith('fd') || address.startsWith('fc');
	const [a, b] = [Number(match[1]), Number(match[2])];
	return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function rpc(id, result) {
	return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
	return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

export function installAgentMcp(app, { token, resolve, version = '', audit = () => {} } = {}) {
	const json = express.json({ limit: '64kb' });
	// Behind the reverse proxy the private-address check sees the proxy, so the
	// bearer token is the real guard. Require at least 32 characters.
	const strongToken = typeof token === 'string' && /^[A-Za-z0-9_-]{32,}$/.test(token);

	app.post('/api/agent/mcp', json, async (req, res) => {
		res.set('Cache-Control', 'no-store');
		if (!strongToken) return res.status(503).json(rpcError(req.body?.id, -32000, 'The Tellybox tool door is not configured.'));
		if (!privatePeer(req)) return res.status(403).json(rpcError(req.body?.id, -32000, 'The tool door is private.'));
		if (!sameSecret('Bearer ' + token, req.get('authorization'))) {
			audit('mcp_denied', { reason: 'token' });
			return res.status(401).json(rpcError(req.body?.id, -32000, 'The tool token was not accepted.'));
		}
		const tools = resolve();
		if (!tools) return res.status(503).json(rpcError(req.body?.id, -32000, 'The read tools are not ready.'));
		const body = req.body;
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return res.status(400).json(rpcError(null, -32600, 'A single JSON-RPC request is required.'));
		}
		const { id = null, method, params = {} } = body;

		if (method === 'initialize') {
			const requested = PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
			res.set('Mcp-Session-Id', randomBytes(16).toString('hex'));
			return res.json(rpc(id, {
				protocolVersion: requested,
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: 'tellybox', version: version || '1.0.0' }
			}));
		}
		if (method === 'notifications/initialized') return res.status(202).end();
		if (method === 'ping') return res.json(rpc(id, {}));
		if (method === 'tools/list') return res.json(rpc(id, { tools: tools.definitions }));
		if (method === 'resources/list') return res.json(rpc(id, { resources: [] }));
		if (method === 'prompts/list') return res.json(rpc(id, { prompts: [] }));
		if (method === 'tools/call') {
			const name = typeof params?.name === 'string' ? params.name : '';
			const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
			if (!tools.names.includes(name)) return res.json(rpcError(id, -32602, 'Unknown tool.'));
			const result = await tools.call(name, args);
			const text = JSON.stringify(result);
			if (text.length > 64 * 1024) {
				return res.json(rpc(id, {
					content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'The result is too large. Narrow the query.' }) }],
					isError: true
				}));
			}
			return res.json(rpc(id, { content: [{ type: 'text', text }], isError: false }));
		}
		return res.json(rpcError(id, -32601, 'Method not found.'));
	});

	app.get('/api/agent/mcp', (req, res) => {
		res.set('Allow', 'POST, DELETE');
		res.status(405).json(rpcError(null, -32000, 'Use POST for MCP requests.'));
	});

	app.delete('/api/agent/mcp', (req, res) => {
		res.set('Cache-Control', 'no-store');
		if (!strongToken) return res.status(503).end();
		if (!sameSecret('Bearer ' + token, req.get('authorization'))) return res.status(401).end();
		res.status(204).end();
	});
}
