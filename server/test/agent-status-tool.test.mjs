import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentTools } from '../agent-tools.mjs';
import { VIEWER_RULES } from '../agent-gateway.mjs';

const TOKEN = 'status-token-fixture-not-a-real-secret';
const REPORT = {
	generatedAt: '2026-12-06T17:00:00.000Z',
	overall: 'warn',
	fails: 1,
	warns: 2,
	message: 'One scheduled job failed; everything else is healthy.',
	items: [
		{ key: 'server', label: 'Server and restarts', level: 'ok', line: 'Tellybox is up with no restarts since 06:00Z.' },
		{ key: 'backups', label: 'Backups', level: 'warn', line: 'Last backup was 30 hours ago from /config/backups. See https://tellybox.online/status for detail.', url: 'http://192.0.2.10:8099/status.json', token: TOKEN, chatId: '123456789' },
		{ key: 'vpn', label: 'VPN egress and DNS', level: 'ok', line: 'Egress and DNS are healthy.' }
	],
	// A hostile upstream body must never be copied into the tool result.
	token: TOKEN,
	url: 'http://192.0.2.10:8099/status.json',
	chatId: '123456789'
};

function fixture(t, overrides = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-status-report-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const tokenFile = path.join(directory, 'status-report-token');
	writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
	const calls = [];
	const tools = createAgentTools({
		version: '0.26.117',
		authDirectory: directory,
		jelly: async () => ({}),
		statusReportUrl: 'http://192.0.2.10:8099',
		statusReportTokenFile: tokenFile,
		statusFetcher: async (url, options) => {
			calls.push({ url: String(url), options });
			return new Response(JSON.stringify(REPORT), { status: 200, headers: { 'content-type': 'application/json' } });
		},
		...overrides
	});
	return { tools, directory, tokenFile, calls };
}

test('status_report is unconfigured when the URL is empty', async t => {
	const { tools, calls } = fixture(t, { statusReportUrl: '' });
	const result = await tools.call('status_report');
	assert.deepEqual(result, { configured: false, reason: 'The status report endpoint is not configured.' });
	assert.equal(calls.length, 0, 'an unconfigured tool makes no request');
});

test('status_report is unconfigured when the token file is missing', async t => {
	const missing = path.join(tmpdir(), 'tellybox-missing-status-token-' + process.pid + '-' + Date.now());
	const { tools, calls } = fixture(t, { statusReportTokenFile: missing });
	const result = await tools.call('status_report');
	assert.equal(result.configured, false);
	assert.equal(result.reason, 'The status report endpoint is not configured.');
	assert.equal(calls.length, 0, 'a missing token makes no request');
});

test('status_report is unconfigured for a non-http(s) address', async t => {
	for (const statusReportUrl of ['file:///config/status-report-token', 'ftp://192.0.2.10/status', 'javascript:alert(1)']) {
		const { tools, calls } = fixture(t, { statusReportUrl });
		const result = await tools.call('status_report');
		assert.deepEqual(result, { configured: false, reason: 'The status report endpoint is not configured.' }, statusReportUrl);
		assert.equal(calls.length, 0, statusReportUrl + ' makes no request');
	}
});

test('status_report returns the six report fields and never the token, URL or chat id', async t => {
	const { tools, calls } = fixture(t);
	const result = await tools.call('tellybox_status_report');
	assert.deepEqual(result, {
		generatedAt: REPORT.generatedAt,
		overall: REPORT.overall,
		fails: REPORT.fails,
		warns: REPORT.warns,
		message: REPORT.message,
		items: [
			{ key: 'server', label: 'Server and restarts', level: 'ok', line: 'Tellybox is up with no restarts since 06:00Z.' },
			{ key: 'backups', label: 'Backups', level: 'warn', line: 'Last backup was 30 hours ago from [path]. See [link] for detail.' },
			{ key: 'vpn', label: 'VPN egress and DNS', level: 'ok', line: 'Egress and DNS are healthy.' }
		]
	});
	assert.deepEqual(Object.keys(result).sort(), ['fails', 'generatedAt', 'items', 'message', 'overall', 'warns']);
	assert.deepEqual(result.items.map(item => item.key), ['server', 'backups', 'vpn'], 'item order is preserved');
	for (const item of result.items) {
		assert.deepEqual(Object.keys(item).sort(), ['key', 'label', 'level', 'line'], 'items carry only the four report fields');
	}
	const serialized = JSON.stringify(result);
	for (const hidden of [TOKEN, '192.0.2.10', '8099', 'status.json', 'http', 'tellybox.online', '/config/backups', 'chatId', '123456789']) {
		assert.equal(serialized.includes(hidden), false, hidden + ' must not appear in the status report');
	}
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, 'http://192.0.2.10:8099/status.json');
	assert.equal(calls[0].options.headers['x-tellybox-status'], TOKEN);
	assert.equal(calls[0].options.redirect, 'error');
	assert.ok(calls[0].options.signal instanceof AbortSignal, 'the request has a timeout signal');
});

test('status_report accepts the text endpoint address and still calls /status.json', async t => {
	const { tools, calls } = fixture(t, { statusReportUrl: 'http://192.0.2.10:8099/status' });
	const result = await tools.call('status_report');
	assert.equal(result.overall, 'warn');
	assert.equal(calls[0].url, 'http://192.0.2.10:8099/status.json');
});

test('status_report returns an empty items list when the upstream omits it', async t => {
	const { tools } = fixture(t, {
		statusFetcher: async () => new Response(JSON.stringify({
			generatedAt: '2026-12-06T17:00:00.000Z', overall: 'pass', fails: 0, warns: 0, message: 'Everything is healthy.'
		}), { status: 200 })
	});
	const result = await tools.call('status_report');
	assert.deepEqual(result.items, []);
	assert.deepEqual(Object.keys(result).sort(), ['fails', 'generatedAt', 'items', 'message', 'overall', 'warns']);
});

test('status_report scrubs 401 and 503 failures', async t => {
	for (const status of [401, 503]) {
		const { tools } = fixture(t, {
			statusFetcher: async () => new Response(JSON.stringify({ error: 'upstream detail' }), { status })
		});
		const result = await tools.call('status_report');
		assert.deepEqual(result, {
			ok: false,
			configured: true,
			error: 'The status report is unavailable right now.'
		}, 'HTTP ' + status);
		const serialized = JSON.stringify(result);
		for (const hidden of [TOKEN, '192.0.2.10', '8099', String(status), 'upstream detail']) {
			assert.equal(serialized.includes(hidden), false, hidden + ' must not appear after HTTP ' + status);
		}
	}
});

test('status_report scrubs a timeout', async t => {
	const { tools } = fixture(t, {
		statusFetcher: async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }); }
	});
	const result = await tools.call('status_report');
	assert.deepEqual(result, {
		ok: false,
		configured: true,
		error: 'The status report is unavailable right now.'
	});
	assert.equal(JSON.stringify(result).includes('TimeoutError'), false);
});

test('status_report scrubs an unreachable host and an unreadable body', async t => {
	const unreachable = fixture(t, {
		statusFetcher: async () => { throw new Error('connect ECONNREFUSED 192.0.2.10:8099'); }
	});
	assert.deepEqual(await unreachable.tools.call('status_report'), {
		ok: false,
		configured: true,
		error: 'The status report is unavailable right now.'
	});
	const unreadable = fixture(t, {
		statusFetcher: async () => new Response('not json', { status: 200 })
	});
	assert.deepEqual(await unreadable.tools.call('status_report'), {
		ok: false,
		configured: true,
		error: 'The status report is unavailable right now.'
	});
});

test('family is denied the admin-only status report and admin can see it', async t => {
	const allow = VIEWER_RULES.findIndex(rule => rule.action === 'tellybox_*' && rule.effect === 'allow');
	const deny = VIEWER_RULES.findIndex(rule => rule.action === 'tellybox_status_report' && rule.effect === 'deny');
	assert.ok(allow >= 0, 'family keeps the typed read tools');
	assert.ok(deny > allow, 'the explicit family deny overrides the wildcard allow');
	assert.equal(VIEWER_RULES.some(rule => rule.action === 'tellybox_status_report' && rule.effect === 'allow'), false);

	const { tools } = fixture(t);
	assert.ok(tools.names.includes('status_report'), 'admin resolves the tool');
	const definition = tools.definitions.find(item => item.name === 'status_report');
	assert.ok(definition, 'admin lists the tool');
	assert.deepEqual(definition.inputSchema, { type: 'object', additionalProperties: false, properties: {} });
});
