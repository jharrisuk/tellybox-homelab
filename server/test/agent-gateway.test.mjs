import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installAgent, isFinishedAssistant, scrub, scrubText, VIEWER_RULES } from '../agent-gateway.mjs';

function fakeClient(events = []) {
	const calls = [];
	let sessionCost = 0;
	let created = 0;
	return {
		calls,
		async create(options) { calls.push({ type: 'create', options }); created += 1; return { id: 'ses_' + created }; },
		async session(id) { return { id, cost: sessionCost }; },
		setCost(value) { sessionCost = value; },
		async prompt(id, text) { calls.push({ type: 'prompt', id, text }); },
		async interrupt(id) { calls.push({ type: 'interrupt', id }); },
		async reply(sessionID, requestID, decision) { calls.push({ type: 'reply', sessionID, requestID, decision }); },
		async messages() { return { data: [{ type: 'user', text: 'see 192.168.0.5 at /home/example/x token=abc' }], cursor: null }; },
		async models() { return [{ id: 'deepseek/deepseek-flash' }]; },
		async providers() { return [{ id: 'deepseek' }]; },
		async integration() { return { connections: [{ type: 'env', name: 'DEEPSEEK_API_KEY' }] }; },
		async info() { return { ok: true, version: '2.0.0' }; },
		async events() {
			const body = events.map(event => `event: message\ndata: ${JSON.stringify(event)}\n\n`).join('');
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
	};
}

async function fixture(t, options = {}) {
	const {
		local = false,
		role,
		owner = 'device:1',
		client = fakeClient(),
		fullFamily = false,
		envDisabled = false,
		enabled = true,
		dailyBudgetUsd,
		clock,
		viewerLimit,
		sessions
	} = options;
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-agent-'));
	if (enabled) writeFileSync(path.join(directory, 'agent.json'), JSON.stringify({ enabled: true }));
	if (sessions) writeFileSync(path.join(directory, 'agent-sessions.json'), JSON.stringify(sessions));
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		req.jserverLocal = local;
		req.jserverApp = role ? { role } : undefined;
		req.jserverViewer = { ip: '203.0.113.9', deviceName: 'Phone' };
		// Additive test hook: a request may carry its own owner so one gateway
		// can be probed as two devices. Existing tests send no such header.
		req.jserverOwner = req.get('x-test-owner') || owner;
		req.jserverOrigin = 'http://test.local';
		next();
	});
	installAgent(app, {
		directory,
		publicDirectory: path.resolve('public'),
		client,
		workspace: '/tmp/workspace',
		publicOrigin: '',
		fullFamily,
		envDisabled,
		...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
		...(clock ? { clock } : {}),
		...(viewerLimit ? { viewerLimit } : {})
	});
	const server = await new Promise(resolve => {
		const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
	});
	t.after(() => {
		server.closeAllConnections();
		server.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	const call = (route, { method = 'GET', body, headers = {} } = {}) => fetch(base + route, {
		method,
		headers: {
			// A resolved jserverApp comes from an approved app credential, so a
			// configured role carries the app token. Tests that need a plain
			// local browser omit the role and stay credential-less.
			...(role ? { Authorization: 'Bearer app-token' } : {}),
			...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: 'http://test.local' }),
			...headers
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { base, call, client, directory };
}

test('viewer gets the family agent with narrowing rules', async t => {
	const { call, client } = await fixture(t, { role: 'viewer' });
	const response = await call('/api/agent/ask', { method: 'POST', body: { text: 'why is it buffering?' } });
	assert.equal(response.status, 202);
	const body = await response.json();
	assert.equal(body.agent, 'family');
	assert.equal(body.role, 'viewer');
	const create = client.calls.find(entry => entry.type === 'create');
	assert.equal(create.options.agent, 'family');
	assert.deepEqual(create.options.permissions, VIEWER_RULES);
	assert.equal(create.options.directory, '/tmp/workspace');
});

test('a persisted family session with stale rules is recreated', async t => {
	const { call, client } = await fixture(t, {
		role: 'viewer',
		owner: 'device:1',
		sessions: { 'device:1': { id: 'ses_old', agent: 'family' } }
	});
	const response = await call('/api/agent/ask', { method: 'POST', body: { text: 'why is it buffering?' } });
	assert.equal(response.status, 202);
	const creates = client.calls.filter(entry => entry.type === 'create');
	assert.equal(creates.length, 1, 'a family session without a rules signature is recreated');
	assert.equal(creates[0].options.agent, 'family');
	assert.deepEqual(creates[0].options.permissions, VIEWER_RULES);
	assert.notEqual(client.calls.find(entry => entry.type === 'prompt').id, 'ses_old');
});

test('a persisted family session with current rules is reused', async t => {
	const { call, client } = await fixture(t, {
		role: 'viewer',
		owner: 'device:1',
		sessions: { 'device:1': { id: 'ses_old', agent: 'family', rules: JSON.stringify(VIEWER_RULES) } }
	});
	const response = await call('/api/agent/ask', { method: 'POST', body: { text: 'why is it buffering?' } });
	assert.equal(response.status, 202);
	assert.equal(client.calls.filter(entry => entry.type === 'create').length, 0, 'a current family session is reused');
	assert.equal(client.calls.find(entry => entry.type === 'prompt').id, 'ses_old');
});

test('admin gets the full agent with no narrowing rules', async t => {
	const { call, client } = await fixture(t, { role: 'admin' });
	const response = await call('/api/agent/ask', { method: 'POST', body: { text: 'tail the log' } });
	assert.equal(response.status, 202);
	const body = await response.json();
	assert.equal(body.agent, 'admin');
	const create = client.calls.find(entry => entry.type === 'create');
	assert.equal(create.options.agent, 'admin');
	assert.equal('permissions' in create.options, false);
});

test('a viewer app on the home network stays a viewer', async t => {
	const { call, client } = await fixture(t, { local: true, role: 'viewer' });
	const response = await call('/api/agent/ask', {
		method: 'POST',
		body: { text: 'why is it buffering?' },
		headers: { Authorization: 'Bearer app-token' }
	});
	assert.equal(response.status, 202);
	const body = await response.json();
	assert.equal(body.role, 'viewer');
	assert.equal(body.agent, 'family');
	const create = client.calls.find(entry => entry.type === 'create');
	assert.equal(create.options.agent, 'family');
	assert.deepEqual(create.options.permissions, VIEWER_RULES);
	// The implicit local admin must not win over the app's viewer role.
	assert.equal((await call('/api/agent/config', { headers: { Authorization: 'Bearer app-token' } })).status, 403);
});

test('an admin app on the home network is still an admin', async t => {
	const { call, client } = await fixture(t, { local: true, role: 'admin' });
	const response = await call('/api/agent/ask', {
		method: 'POST',
		body: { text: 'tail the log' },
		headers: { Authorization: 'Bearer app-token' }
	});
	assert.equal(response.status, 202);
	const body = await response.json();
	assert.equal(body.role, 'admin');
	assert.equal(body.agent, 'admin');
	const create = client.calls.find(entry => entry.type === 'create');
	assert.equal('permissions' in create.options, false);
});

test('a local browser without an app credential is an admin', async t => {
	const { call } = await fixture(t, { local: true });
	const body = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).json();
	assert.equal(body.role, 'admin');
	assert.equal(body.agent, 'admin');
});

test('a remote viewer without an app credential stays a viewer', async t => {
	const { call } = await fixture(t, { local: false });
	const body = await (await call('/api/agent/state')).json();
	assert.equal(body.role, 'viewer');
	assert.equal(body.agent, 'family');
});

test('a write without a matching Origin is refused', async t => {
	const { base } = await fixture(t, { role: 'viewer' });
	const response = await fetch(base + '/api/agent/ask', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ text: 'hello' })
	});
	assert.equal(response.status, 403);
});

test('viewer rules expose no grep, read or glob allow', () => {
	for (const action of ['read', 'glob', 'grep', 'shell']) {
		assert.equal(VIEWER_RULES.some(rule => rule.action === action && rule.effect === 'allow'), false, action);
	}
	assert.ok(VIEWER_RULES.some(rule => rule.action === 'tellybox_*' && rule.effect === 'allow'));
	assert.ok(VIEWER_RULES.some(rule => rule.action === 'tellybox_playback_diagnose' && rule.effect === 'deny'));
});

test('viewer rules deny the admin write tools and keep the read family surface', () => {
	const generic = VIEWER_RULES.findIndex(rule => rule.action === 'tellybox_*' && rule.effect === 'allow');
	assert.ok(generic >= 0);
	for (const action of ['tellybox_download_remove', 'tellybox_download_pause', 'tellybox_download_recheck', 'tellybox_request_title', 'tellybox_bandwidth_limit']) {
		const index = VIEWER_RULES.findIndex(rule => rule.action === action && rule.effect === 'deny');
		assert.ok(index > generic, action + ' deny must follow the generic allow');
		// No later broad allow may reopen a denied write action.
		assert.equal(VIEWER_RULES.slice(index + 1).some(rule => rule.action === action && rule.effect === 'allow'), false, action + ' is reopened');
	}
	for (const action of ['tellybox_watching_now', 'tellybox_title_lookup', 'tellybox_downloads_item', 'tellybox_requests_status']) {
		assert.equal(VIEWER_RULES.some(rule => rule.action === action && rule.effect === 'deny'), false, action + ' must stay readable');
	}
});

test('an app token is not held to browser Origin CSRF', async t => {
	const { base } = await fixture(t, { role: 'admin' });
	const response = await fetch(base + '/api/agent/ask', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: 'Bearer app-token' },
		body: JSON.stringify({ text: 'hello' })
	});
	assert.equal(response.status, 202);
});

test('the viewer limit blocks a second prompt in the hour', async t => {
	const { call, client } = await fixture(t, { role: 'viewer', viewerLimit: { hour: 1, day: 1 } });
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'one' } })).status, 202);
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'two' } })).status, 429);
	assert.equal(client.calls.filter(entry => entry.type === 'prompt').length, 1);
});

test('the local daily budget blocks the next ask after the cap and audits a number', async t => {
	const client = fakeClient();
	const { call, directory } = await fixture(t, { role: 'admin', client, dailyBudgetUsd: 0.01 });
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'one' } })).status, 202);
	client.setCost(0.02);
	const blocked = await call('/api/agent/ask', { method: 'POST', body: { text: 'two' } });
	assert.equal(blocked.status, 429);
	assert.match((await blocked.json()).error, /budget/i);
	assert.equal(client.calls.filter(entry => entry.type === 'prompt').length, 1);
	const audit = readFileSync(path.join(directory, 'agent-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
	assert.ok(audit.some(entry => entry.type === 'cost' && typeof entry.cost === 'number'));
	assert.ok(audit.some(entry => entry.type === 'budget_blocked' && typeof entry.spent === 'number'));
});

test('a session that already cost more than the budget is allowed after UTC midnight', async t => {
	let now = Date.UTC(2026, 10, 28, 23, 0, 0);
	const client = fakeClient();
	client.setCost(6);
	const { call } = await fixture(t, { role: 'admin', client, dailyBudgetUsd: 5, clock: () => now });
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'before midnight' } })).status, 429);
	now += 2 * 60 * 60 * 1000;
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'after midnight' } })).status, 202);
	assert.equal(client.calls.filter(entry => entry.type === 'prompt').length, 1);
});

test('a failed session cost read does not reset the budget baseline', async t => {
	const client = fakeClient();
	let fail = false;
	client.session = async id => {
		if (fail) throw new Error('runtime read failed');
		return { id, cost: 0.015 };
	};
	const { call } = await fixture(t, { role: 'admin', client, dailyBudgetUsd: 0.02 });
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'one' } })).status, 202);
	fail = true;
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'two' } })).status, 202, 'a failed read must not reset the baseline');
	fail = false;
	client.session = async id => ({ id, cost: 0.016 });
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'three' } })).status, 202, 'only the 0.001 delta is charged');
	client.session = async id => ({ id, cost: 0.025 });
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'four' } })).status, 429);
});

test('viewers cannot reply to permission prompts', async t => {
	const { call } = await fixture(t, { role: 'viewer' });
	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).json();
	const response = await call('/api/agent/permission', {
		method: 'POST',
		body: { sessionID: asked.sessionID, requestID: 'req_1', decision: 'once' }
	});
	assert.equal(response.status, 403);
});

test('admins can reply only to their own session, using decision', async t => {
	const { call, client } = await fixture(t, { role: 'admin' });
	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).json();
	const own = await call('/api/agent/permission', {
		method: 'POST',
		body: { sessionID: asked.sessionID, requestID: 'req_1', decision: 'once' }
	});
	assert.equal(own.status, 200);
	const reply = client.calls.find(entry => entry.type === 'reply');
	assert.equal(reply.decision, 'once');
	const other = await call('/api/agent/permission', {
		method: 'POST',
		body: { sessionID: 'ses_other', requestID: 'req_1', decision: 'once' }
	});
	assert.equal(other.status, 403);
});

test('the legacy reply field is still accepted at the gateway edge', async t => {
	const { call, client } = await fixture(t, { role: 'admin' });
	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).json();
	assert.equal((await call('/api/agent/permission', {
		method: 'POST', body: { sessionID: asked.sessionID, requestID: 'req_2', reply: 'reject' }
	})).status, 200);
	assert.equal(client.calls.find(entry => entry.type === 'reply').decision, 'reject');
});

test('viewer SSE redacts values and hides permission prompts', async t => {
	const events = [
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'see 192.168.0.5 at /home/example/x token=abc' } },
		{ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'p1', action: 'shell', resources: ['rm -rf /'] } },
		{ type: 'session.idle', data: { sessionID: 'ses_1' } }
	];
	const { base, call } = await fixture(t, { role: 'viewer', client: fakeClient(events) });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const stream = await (await fetch(base + '/api/agent/events')).text();
	assert.match(stream, /\[ip\]/);
	assert.match(stream, /\[path\]/);
	assert.match(stream, /\[redacted\]/);
	assert.doesNotMatch(stream, /permission\.asked/);
	assert.doesNotMatch(stream, /192\.168\.0\.5/);
});

test('viewer streaming redaction survives chunk boundaries', async t => {
	const events = [
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'API_' } },
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'KEY=' } },
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'synthetic-secret ' } },
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'from 192.168.' } },
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: '0.5 at /home/' } },
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'jh/x' } },
		{ type: 'session.idle', data: { sessionID: 'ses_1' } }
	];
	const { base, call } = await fixture(t, { role: 'viewer', client: fakeClient(events) });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const stream = await (await fetch(base + '/api/agent/events')).text();
	const deltas = stream
		.split('\n\n')
		.map(frame => frame.split('\n').find(line => line.startsWith('data:')))
		.filter(Boolean)
		.map(line => {
			try { return JSON.parse(line.slice(5).trim()); } catch { return null; }
		})
		.filter(payload => payload?.type === 'session.text.delta')
		.map(payload => String(payload.data?.delta ?? ''))
		.join('');
	assert.match(deltas, /\[redacted\]/);
	assert.match(deltas, /\[ip\]/);
	assert.match(deltas, /\[path\]/);
	assert.equal(deltas.includes('synthetic-secret'), false);
	assert.equal(deltas.includes('192.168'), false);
	assert.equal(deltas.includes('/home/'), false);
});

test('admin SSE keeps raw values and permission prompts', async t => {
	const events = [
		{ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'see 192.168.0.5 at /home/example/x' } },
		{ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'p1', action: 'shell', resources: ['git push'] } },
		{ type: 'session.idle', data: { sessionID: 'ses_1' } }
	];
	const { call } = await fixture(t, { role: 'admin', client: fakeClient(events) });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const stream = await (await call('/api/agent/events')).text();
	assert.match(stream, /192\.168\.0\.5/);
	assert.match(stream, /permission\.asked/);
});

test('viewer message history is redacted and admin history is raw', async t => {
	const viewer = await fixture(t, { role: 'viewer' });
	const viewerAsk = await (await viewer.call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).json();
	const viewerMessages = await (await viewer.call('/api/agent/messages')).json();
	assert.equal(viewerMessages.messages[0].text.includes('[ip]'), true);
	assert.equal(viewerMessages.messages[0].text.includes('192.168.0.5'), false);

	const admin = await fixture(t, { role: 'admin', owner: 'device:2' });
	await admin.call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const adminMessages = await (await admin.call('/api/agent/messages')).json();
	assert.equal(adminMessages.messages[0].text.includes('192.168.0.5'), true);
	assert.ok(viewerAsk.sessionID);
});

test('the audit line records actor, role and a redacted preview', async t => {
	const { call, directory } = await fixture(t, { role: 'viewer' });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'my ip is 192.168.0.5' } });
	const lines = readFileSync(path.join(directory, 'agent-audit.jsonl'), 'utf8').trim().split('\n');
	const entry = JSON.parse(lines[0]);
	assert.equal(entry.type, 'ask');
	assert.equal(entry.role, 'viewer');
	assert.equal(entry.actor, 'Phone');
	assert.match(entry.preview, /\[ip\]/);
	assert.doesNotMatch(entry.preview, /192\.168\.0\.5/);
});

test('the assistant defaults off and reports the config without a model call', async t => {
	const { call, client } = await fixture(t, { role: 'admin', enabled: false });
	const config = await (await call('/api/agent/config')).json();
	assert.equal(config.enabled, false);
	assert.equal(config.killSwitch, false);
	assert.equal(config.envDisabled, false);
	assert.equal(config.available, true);
	assert.equal(config.model, 'deepseek/deepseek-flash');
	assert.equal(config.keyConfigured, true);
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).status, 503);
	assert.equal((await call('/api/agent/messages')).status, 503);
	assert.equal(client.calls.length, 0);
});

test('keyConfigured follows the DeepSeek integration connections', async t => {
	const missing = fakeClient();
	missing.integration = async () => ({ connections: [] });
	const off = await fixture(t, { role: 'admin', client: missing });
	// A fresh directory/fixture keeps the 10s health memo from the other case.
	const missingConfig = await (await off.call('/api/agent/config')).json();
	assert.equal(missingConfig.keyConfigured, false);

	const broken = fakeClient();
	broken.integration = async () => { throw new Error('runtime down'); };
	const unknown = await fixture(t, { role: 'admin', client: broken });
	const unknownConfig = await (await unknown.call('/api/agent/config')).json();
	assert.equal(unknownConfig.keyConfigured, null);
});

test('an admin enables the assistant and it persists in agent.json', async t => {
	const { call, client, directory } = await fixture(t, { role: 'admin' });
	const on = await call('/api/agent/config', { method: 'POST', body: { enabled: true } });
	assert.equal(on.status, 200);
	assert.equal((await on.json()).enabled, true);
	assert.equal(JSON.parse(readFileSync(path.join(directory, 'agent.json'), 'utf8')).enabled, true);
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).status, 202);
	assert.equal(client.calls.filter(entry => entry.type === 'prompt').length, 1);
	const audit = readFileSync(path.join(directory, 'agent-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
	assert.ok(audit.some(line => line.type === 'agent_config'), 'the toggle change is audited');
	const off = await call('/api/agent/config', { method: 'POST', body: { enabled: false } });
	assert.equal(off.status, 200);
	assert.equal((await off.json()).enabled, false);
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).status, 503);
});

test('the kill switch overrides an enabled agent.json', async t => {
	const { call, client, directory } = await fixture(t, { role: 'admin' });
	assert.equal((await call('/api/agent/config', { method: 'POST', body: { enabled: true } })).status, 200);
	writeFileSync(path.join(directory, 'agent-disabled'), '');
	const config = await (await call('/api/agent/config')).json();
	assert.equal(config.enabled, false);
	assert.equal(config.killSwitch, true);
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).status, 503);
	assert.equal(client.calls.filter(entry => entry.type === 'prompt').length, 0);
	rmSync(path.join(directory, 'agent-disabled'));
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).status, 202);
});

test('AGENT_ENABLED=0 hard-disables the assistant even when agent.json is true', async t => {
	const { call, client } = await fixture(t, { role: 'admin', envDisabled: true });
	const on = await call('/api/agent/config', { method: 'POST', body: { enabled: true } });
	assert.equal(on.status, 200);
	const state = await on.json();
	assert.equal(state.enabled, false);
	assert.equal(state.envDisabled, true);
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).status, 503);
	assert.equal(client.calls.length, 0);
});

test('a viewer cannot read or change the assistant config', async t => {
	const { call } = await fixture(t, { role: 'viewer' });
	assert.equal((await call('/api/agent/config')).status, 403);
	assert.equal((await call('/api/agent/config', { method: 'POST', body: { enabled: true } })).status, 403);
});

test('history lists only past chats, with bounded redacted metadata', async t => {
	const { call } = await fixture(t, { role: 'admin' });
	assert.deepEqual((await (await call('/api/agent/history')).json()).sessions, [], 'no history before the first ask');

	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'why is 192.168.0.5 buffering?' } })).json();
	assert.deepEqual((await (await call('/api/agent/history')).json()).sessions, [], 'the live chat is not history');

	assert.equal((await call('/api/agent/new', { method: 'POST', body: {} })).status, 200);
	const past = (await (await call('/api/agent/history')).json()).sessions;
	assert.equal(past.length, 1);
	assert.equal(past[0].id, asked.sessionID);
	assert.match(past[0].title, /\[ip\]/);
	assert.doesNotMatch(past[0].title, /192\.168\.0\.5/);
	assert.equal(typeof past[0].updated, 'number');
	assert.equal(past[0].questions, 1);
	assert.equal('prompt' in past[0], false);
	assert.equal('messages' in past[0], false);
});

test('a new chat forgets the live session, keeps history and is audited', async t => {
	const { call, client, directory } = await fixture(t, { role: 'admin' });
	const first = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'one' } })).json();
	assert.equal((await call('/api/agent/new', { method: 'POST', body: {} })).status, 200);
	const stateAfter = await (await call('/api/agent/state')).json();
	assert.equal(stateAfter.sessionID, null);

	const second = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'two' } })).json();
	assert.notEqual(second.sessionID, first.sessionID);
	assert.equal(client.calls.filter(entry => entry.type === 'create').length, 2);

	const audit = readFileSync(path.join(directory, 'agent-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
	assert.ok(audit.some(entry => entry.type === 'agent_new' && entry.sessionID === first.sessionID));

	assert.equal((await (await call('/api/agent/history')).json()).sessions.length, 1, 'the previous chat stays in history while a new one runs');
});

test('New chat interrupts the running session before forgetting it', async t => {
	const { call, client } = await fixture(t, { role: 'admin' });
	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'one' } })).json();
	assert.equal((await call('/api/agent/new', { method: 'POST', body: {} })).status, 200);
	assert.ok(client.calls.some(entry => entry.type === 'interrupt' && entry.id === asked.sessionID));
	const state = await (await call('/api/agent/state')).json();
	assert.equal(state.sessionID, null);
});

test('New chat keeps the session when the run cannot be stopped', async t => {
	const client = fakeClient();
	client.interrupt = async () => { throw Object.assign(new Error('stop failed'), { status: 502 }); };
	const { call } = await fixture(t, { role: 'admin', client });
	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'one' } })).json();
	const response = await call('/api/agent/new', { method: 'POST', body: {} });
	assert.equal(response.status, 502);
	assert.match((await response.json()).error, /could not be stopped/i);
	const state = await (await call('/api/agent/state')).json();
	assert.equal(state.sessionID, asked.sessionID);
});

test('new chat is refused without a same-origin JSON request', async t => {
	const { base } = await fixture(t, { role: 'admin' });
	const response = await fetch(base + '/api/agent/new', { method: 'POST' });
	assert.equal(response.status, 403);
});

test('history never exceeds twenty entries', async t => {
	const { call } = await fixture(t, { role: 'admin' });
	for (let index = 0; index < 25; index += 1) {
		await call('/api/agent/ask', { method: 'POST', body: { text: 'question ' + index } });
		await call('/api/agent/new', { method: 'POST', body: {} });
	}
	const listed = (await (await call('/api/agent/history')).json()).sessions;
	assert.equal(listed.length, 20);
	assert.equal(listed[0].title, 'question 24');
});

test('transcript returns text rows only and refuses another owner', async t => {
	const client = fakeClient();
	client.messages = async () => ({
		data: [
			{ type: 'user', text: 'what is wrong?' },
			{ type: 'assistant', content: [
				{ type: 'reasoning', text: 'hidden reasoning' },
				{ type: 'text', text: 'The bedroom TV is transcoding.' },
				{ type: 'tool', input: { token: 'secret-token' } }
			] }
		],
		cursor: null
	});
	const { call } = await fixture(t, { role: 'admin', client });
	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).json();
	const response = await call('/api/agent/transcript?session=' + asked.sessionID);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body.messages, [
		{ role: 'user', text: 'what is wrong?' },
		{ role: 'assistant', text: 'The bedroom TV is transcoding.' }
	]);
	assert.doesNotMatch(JSON.stringify(body), /secret-token|hidden reasoning/);

	const other = await fixture(t, { role: 'admin', owner: 'device:other' });
	assert.equal((await other.call('/api/agent/transcript?session=' + asked.sessionID)).status, 404);
	assert.equal((await call('/api/agent/transcript?session=../etc/passwd')).status, 404);
});

test('viewer transcript is redacted', async t => {
	const client = fakeClient();
	client.messages = async () => ({ data: [{ type: 'user', text: 'my ip is 192.168.0.5' }], cursor: null });
	const { call } = await fixture(t, { role: 'viewer', client });
	const asked = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).json();
	const body = await (await call('/api/agent/transcript?session=' + asked.sessionID)).json();
	assert.match(body.messages[0].text, /\[ip\]/);
	assert.doesNotMatch(body.messages[0].text, /192\.168\.0\.5/);
});

test('history, transcript and new are off with the assistant', async t => {
	const { call } = await fixture(t, { role: 'admin', enabled: false });
	assert.equal((await call('/api/agent/history')).status, 503);
	assert.equal((await call('/api/agent/transcript?session=ses_abcdef')).status, 503);
	assert.equal((await call('/api/agent/new', { method: 'POST', body: {} })).status, 503);
});

test('a past chat can be transcribed by id after New chat, and the id is the one requested', async t => {
	const client = fakeClient();
	const asked = new Set();
	client.messages = async id => {
		asked.add(id);
		return { data: [{ type: 'user', text: 'chat ' + id }], cursor: null };
	};
	const { call } = await fixture(t, { role: 'admin', client });
	const first = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'one' } })).json();
	assert.equal((await call('/api/agent/new', { method: 'POST', body: {} })).status, 200);
	const second = await (await call('/api/agent/ask', { method: 'POST', body: { text: 'two' } })).json();
	assert.notEqual(first.sessionID, second.sessionID);

	const body = await (await call('/api/agent/transcript?session=' + first.sessionID)).json();
	assert.equal(body.session, first.sessionID);
	assert.equal(body.messages[0].text, 'chat ' + first.sessionID);
	assert.ok(asked.has(first.sessionID), 'the requested id is what the runtime was read for');
});

test('a failed prompt leaves no history entry and another owner sees none', async t => {
	const client = fakeClient();
	client.prompt = async () => { throw Object.assign(new Error('upstream'), { status: 500 }); };
	const failing = await fixture(t, { role: 'admin', client });
	assert.equal((await failing.call('/api/agent/ask', { method: 'POST', body: { text: 'never' } })).status, 502);
	assert.deepEqual((await (await failing.call('/api/agent/history')).json()).sessions, []);

	const working = await fixture(t, { role: 'admin', owner: 'device:mine' });
	await working.call('/api/agent/ask', { method: 'POST', body: { text: 'mine' } });
	await working.call('/api/agent/new', { method: 'POST', body: {} });
	const other = await fixture(t, { role: 'admin', owner: 'device:other' });
	assert.deepEqual((await (await other.call('/api/agent/history')).json()).sessions, []);
});

test('scrub covers the documented patterns', () => {
	const value = scrub({
		ip: '192.168.0.5',
		path: '/home/example/td136-runtime',
		secret: 'token=abc123',
		email: 'someone@example.com',
		url: 'https://user:pass@example.com/x'
	});
	assert.equal(value.ip, '[ip]');
	assert.equal(value.path, '[path]');
	assert.equal(value.secret, '[redacted]');
	assert.equal(value.email, '[email]');
	assert.equal(value.url, 'https://[redacted]@example.com/x');
});

test('scrub redacts prefixed secret identifiers, JSON keys and environ blobs', () => {
	const blob = [
		'DEEPSEEK_API_KEY=sk-live-deepseek',
		'TELLYBOX_TOOL_TOKEN=tool-token-value',
		'OPENCODE_PASSWORD=opencode-password',
		'{"apiKey":"json-api-key","name":"keep me"}',
		'{"key":"bare-json-key","keep":"visible"}',
		'{"msg":"{\\"apiKey\\":\\"escaped-secret\\"}"}',
		'Authorization: Bearer abcdefghijklmnop',
		'CUSTOM_SECRET: custom-secret-value',
		'path=/home/example/private token=abc'
	].join('\n');
	const text = scrubText(blob);
	for (const secret of ['sk-live-deepseek', 'tool-token-value', 'opencode-password', 'json-api-key', 'bare-json-key', 'escaped-secret', 'abcdefghijklmnop', 'custom-secret-value']) {
		assert.equal(text.includes(secret), false, secret + ' must not survive');
	}
	assert.match(text, /DEEPSEEK_API_KEY=\[redacted\]/);
	assert.match(text, /TELLYBOX_TOOL_TOKEN=\[redacted\]/);
	assert.match(text, /OPENCODE_PASSWORD=\[redacted\]/);
	assert.match(text, /"apiKey":"\[redacted\]"/);
	assert.match(text, /Bearer \[redacted\]/);
	assert.match(text, /"name":"keep me"/);

	const object = scrub({
		apiKey: 'json-value',
		key: 'bare-key-value',
		DEEPSEEK_API_KEY: 'env-value',
		OPENCODE_PASSWORD: 'password-value',
		keep: 'visible'
	});
	assert.equal(object.apiKey, '[redacted]');
	assert.equal(object.key, '[redacted]');
	assert.equal(object.DEEPSEEK_API_KEY, '[redacted]');
	assert.equal(object.OPENCODE_PASSWORD, '[redacted]');
	assert.equal(object.keep, 'visible');
});

test('the chat page guards late responses and only confirms a successful stop', () => {
	const chat = readFileSync(new URL('../public/agent-chat.js', import.meta.url), 'utf8');
	assert.ok((chat.match(/const gen = generation;/g) || []).length >= 3, 'boot, rehydrate, ask and listen capture the generation');
	assert.ok((chat.match(/if \(gen !== generation\) return;/g) || []).length >= 6, 'each await and stream callback rechecks it');
	assert.match(chat, /stop\.disabled = true;/);
	assert.match(chat, /else if \(response\.status === 409\)/);
	assert.match(chat, /if \(response\.ok\) \{\s*\n\s*busy\(false\);\s*\n\s*setStatus\('Stopped\.', 'ok'\);/);
});

// --- Message shape contract and the running flag -------------------------
//
// Sanitised OpenCode V2 message fixtures, hand-built from the
// Session.Message.User / Session.Message.Assistant schemas in
// https://opencode.ai/docs/openapi.json (checked 2026-12-01). No live service
// is called. Assistant messages require id/time/type/agent/model/content;
// time.completed is an optional epoch-ms number that only appears once the
// message is finished, so a running message is the same shape without it.

function userFixture(id, created, text = 'why is it buffering?') {
	return { id, type: 'user', time: { created }, text };
}

function assistantFixture(id, created, { completed, text = 'The bedroom TV is transcoding.' } = {}) {
	const message = {
		id,
		type: 'assistant',
		agent: 'family',
		model: { id: 'deepseek-flash', providerID: 'deepseek' },
		time: { created },
		content: [
			{ type: 'reasoning', text: 'checking the playback path' },
			{ type: 'text', text }
		]
	};
	if (completed !== undefined) message.time.completed = completed;
	return message;
}

test('finished assistant messages keep the app contract through /api/agent/messages', async t => {
	const completed = 1_764_000_000_000;
	const rows = [
		userFixture('msg_u1', completed - 4_000),
		assistantFixture('msg_a1', completed - 3_900, { completed })
	];
	const client = fakeClient();
	client.messages = async () => ({ data: rows, cursor: 'cur_1' });
	const admin = await fixture(t, { role: 'admin', client });
	await admin.call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const response = await admin.call('/api/agent/messages');
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.cursor, 'cur_1');
	assert.deepEqual(body.messages, rows, 'admin messages pass through untouched');
	const finished = body.messages[1];
	assert.equal(finished.type, 'assistant');
	assert.ok(Array.isArray(finished.content));
	assert.equal(finished.content.find(part => part.type === 'text').text, 'The bedroom TV is transcoding.');
	assert.equal(typeof finished.time.completed, 'number');
	assert.equal(isFinishedAssistant(finished), true);

	const viewerClient = fakeClient();
	viewerClient.messages = async () => ({ data: rows, cursor: 'cur_1' });
	const viewer = await fixture(t, { role: 'viewer', client: viewerClient });
	await viewer.call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const scrubbed = await (await viewer.call('/api/agent/messages')).json();
	const seen = scrubbed.messages[1];
	assert.equal(seen.type, 'assistant');
	assert.ok(Array.isArray(seen.content));
	assert.equal(seen.content.find(part => part.type === 'text').text, 'The bedroom TV is transcoding.');
	assert.equal(typeof seen.time.completed, 'number');
	assert.equal(seen.time.completed, completed, 'scrubbing must not drop the completion stamp');
	assert.equal(isFinishedAssistant(seen), true);
});

test('running assistant messages have no time.completed', async t => {
	const rows = [
		userFixture('msg_u1', 1_764_000_000_000),
		assistantFixture('msg_a1', 1_764_000_000_100)
	];
	const client = fakeClient();
	client.messages = async () => ({ data: rows, cursor: null });
	const { call } = await fixture(t, { role: 'admin', client });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const body = await (await call('/api/agent/messages')).json();
	const running = body.messages[1];
	assert.equal(running.type, 'assistant');
	assert.ok(Array.isArray(running.content));
	assert.equal(running.content.find(part => part.type === 'text').text, 'The bedroom TV is transcoding.');
	assert.equal('completed' in running.time, false);
	assert.equal(isFinishedAssistant(running), false);
});

test('isFinishedAssistant pins the message contract', () => {
	const finished = assistantFixture('msg_a1', 100, { completed: 200 });
	assert.equal(isFinishedAssistant(finished), true);
	assert.equal(isFinishedAssistant(assistantFixture('msg_a2', 100)), false, 'no completed stamp while running');
	assert.equal(isFinishedAssistant(userFixture('msg_u1', 100)), false);
	assert.equal(isFinishedAssistant(null), false);
	assert.equal(isFinishedAssistant(undefined), false);
	assert.equal(isFinishedAssistant({ ...finished, content: undefined }), false);
	assert.equal(isFinishedAssistant({ ...finished, type: 'user' }), false);
	assert.equal(isFinishedAssistant({ ...finished, time: { created: 100, completed: null } }), false);
	assert.equal(isFinishedAssistant({ ...finished, time: { created: 100, completed: '200' } }), false);
	assert.equal(isFinishedAssistant({ ...finished, time: { created: 100, completed: NaN } }), false);
});

test('state carries running:false with no session and keeps every existing field', async t => {
	const { call } = await fixture(t, { role: 'viewer' });
	const response = await call('/api/agent/state');
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.running, false);
	assert.equal(body.sessionID, null);
	for (const key of ['role', 'agent', 'enabled', 'killSwitch', 'envDisabled', 'available', 'model', 'keyConfigured', 'sessionID', 'version', 'fullFamily']) {
		assert.ok(key in body, key + ' must survive');
	}
	assert.equal(body.role, 'viewer');
	assert.equal(body.agent, 'family');
	assert.equal((await call('/api/agent/messages')).status, 409, 'messages still asks for a question first');
});

test('running is true after 202 while the answer message does not exist yet', async t => {
	const client = fakeClient();
	// The prompt is queued but the inbox has not projected into /message yet.
	client.messages = async () => ({ data: [], cursor: null });
	const { call } = await fixture(t, { role: 'admin', client });
	assert.equal((await (await call('/api/agent/state')).json()).running, false);
	const asked = await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	assert.equal(asked.status, 202);
	const { sessionID } = await asked.json();
	const state = await (await call('/api/agent/state')).json();
	assert.equal(state.running, true);
	assert.equal(state.sessionID, sessionID);
});

test('running stays true while the newest assistant message is unfinished and flips false on completion', async t => {
	const created = Date.now();
	const answer = assistantFixture('msg_a1', created + 10);
	const rows = [userFixture('msg_u1', created), answer];
	let reads = 0;
	const client = fakeClient();
	client.messages = async () => { reads += 1; return { data: rows, cursor: null }; };
	const { call } = await fixture(t, { role: 'admin', client });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	assert.equal((await (await call('/api/agent/state')).json()).running, true);
	answer.time.completed = Date.now(); // the run finishes
	assert.equal((await (await call('/api/agent/state')).json()).running, false);
	const readsAfter = reads;
	assert.equal((await (await call('/api/agent/state')).json()).running, false);
	assert.equal(reads, readsAfter, 'a proven completion is not re-read on every poll');
});

test('a previous turn completed before the ask cannot clear the new run', async t => {
	let now = 1_764_000_000_000;
	const oldAnswer = assistantFixture('msg_a1', now - 9_000, { completed: now - 8_000 });
	const rows = [userFixture('msg_u1', now - 9_500), oldAnswer];
	const client = fakeClient();
	client.messages = async () => ({ data: rows, cursor: null });
	const { call } = await fixture(t, { role: 'admin', client, clock: () => now });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'second question' } });
	// The new prompt is queued but its messages are not projected yet: the
	// newest assistant message is still the previous turn's, completed before
	// this acceptance. It must not prove the new run finished.
	assert.equal((await (await call('/api/agent/state')).json()).running, true);
	now += 1_000;
	const newAnswer = assistantFixture('msg_a2', now);
	rows.push(userFixture('msg_u2', now), newAnswer);
	assert.equal((await (await call('/api/agent/state')).json()).running, true, 'unfinished new answer keeps running');
	now += 2_000;
	newAnswer.time.completed = now;
	assert.equal((await (await call('/api/agent/state')).json()).running, false);
});

test('stop and new chat end the accepted run', async t => {
	const client = fakeClient();
	client.messages = async () => ({ data: [userFixture('msg_u1', 1_764_000_000_000)], cursor: null });
	const { call } = await fixture(t, { role: 'admin', client });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	assert.equal((await (await call('/api/agent/state')).json()).running, true);
	assert.equal((await call('/api/agent/stop', { method: 'POST', body: {} })).status, 200);
	const stopped = await (await call('/api/agent/state')).json();
	assert.equal(stopped.running, false);
	assert.ok(stopped.sessionID, 'stop keeps the session');

	await call('/api/agent/ask', { method: 'POST', body: { text: 'again' } });
	assert.equal((await (await call('/api/agent/state')).json()).running, true);
	assert.equal((await call('/api/agent/new', { method: 'POST', body: {} })).status, 200);
	const fresh = await (await call('/api/agent/state')).json();
	assert.equal(fresh.running, false);
	assert.equal(fresh.sessionID, null);
});

test('a stop that finds the session gone clears running with the session', async t => {
	const client = fakeClient();
	client.messages = async () => ({ data: [], cursor: null });
	client.interrupt = async () => { throw Object.assign(new Error('gone'), { status: 404 }); };
	const { call } = await fixture(t, { role: 'admin', client });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	assert.equal((await call('/api/agent/stop', { method: 'POST', body: {} })).status, 409);
	const state = await (await call('/api/agent/state')).json();
	assert.equal(state.running, false);
	assert.equal(state.sessionID, null);
});

test('a refused ask never marks running', async t => {
	const client = fakeClient();
	client.prompt = async () => { throw Object.assign(new Error('upstream'), { status: 500 }); };
	const { call } = await fixture(t, { role: 'admin', client });
	assert.equal((await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } })).status, 502);
	const state = await (await call('/api/agent/state')).json();
	assert.equal(state.running, false, 'a session without an accepted run is not running');
});

test('an unreadable runtime cannot prove completion, so running stays true and state still answers', async t => {
	const client = fakeClient();
	client.messages = async () => { throw new Error('runtime down'); };
	const { call } = await fixture(t, { role: 'admin', client });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const started = Date.now();
	const response = await call('/api/agent/state');
	assert.equal(response.status, 200);
	assert.equal((await response.json()).running, true);
	assert.ok(Date.now() - started < 5_000, 'state must not wait on the 90s client timeout');
});

test('a hung message read does not hang the state route', { timeout: 10_000 }, async t => {
	const client = fakeClient();
	client.messages = () => new Promise(() => {}); // never settles
	const { call } = await fixture(t, { role: 'admin', client });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	const started = Date.now();
	const response = await call('/api/agent/state');
	assert.equal(response.status, 200);
	assert.equal((await response.json()).running, true, 'no proof means still running');
	const elapsed = Date.now() - started;
	assert.ok(elapsed >= 1_000 && elapsed < 5_000, 'bounded proof wait, got ' + elapsed + 'ms');
});

test('running is tracked per owner', async t => {
	const client = fakeClient();
	client.messages = async () => ({ data: [], cursor: null });
	const { call } = await fixture(t, { role: 'admin', client });
	await call('/api/agent/ask', { method: 'POST', body: { text: 'hello' }, headers: { 'x-test-owner': 'device:1' } });
	const mine = await (await call('/api/agent/state', { headers: { 'x-test-owner': 'device:1' } })).json();
	const other = await (await call('/api/agent/state', { headers: { 'x-test-owner': 'device:2' } })).json();
	assert.equal(mine.running, true);
	assert.ok(mine.sessionID);
	assert.equal(other.running, false);
	assert.equal(other.sessionID, null);
});

test('the running addition leaves role auth and status codes unchanged', async t => {
	const viewer = await fixture(t, { local: true, role: 'viewer' });
	assert.equal((await viewer.call('/api/agent/config')).status, 403);
	const asked = await viewer.call('/api/agent/ask', { method: 'POST', body: { text: 'hello' } });
	assert.equal(asked.status, 202);
	assert.equal((await asked.json()).role, 'viewer');
	const state = await (await viewer.call('/api/agent/state')).json();
	assert.equal(state.role, 'viewer');
	assert.equal(state.agent, 'family');
	assert.equal(state.running, true);

	const admin = await fixture(t, { local: true, role: 'admin' });
	const adminState = await (await admin.call('/api/agent/state')).json();
	assert.equal(adminState.role, 'admin');
	assert.equal(adminState.agent, 'admin');
	assert.equal(adminState.running, false);
	assert.equal((await admin.call('/api/agent/config')).status, 200);

	const local = await fixture(t, { local: true });
	assert.equal((await (await local.call('/api/agent/state')).json()).role, 'admin');
});
