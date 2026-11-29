import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8');
const page = readFileSync(new URL('../public/agent.html', import.meta.url), 'utf8');
const gateway = readFileSync(new URL('../agent-gateway.mjs', import.meta.url), 'utf8');
const config = readFileSync(new URL('../../deploy/agent/opencode.json', import.meta.url), 'utf8');

test('the gateway is mounted after the auth and maintenance gates', () => {
	const auth = server.indexOf('installAuth(app,');
	const maintenance = server.indexOf('maintenance.middleware({');
	const agent = server.indexOf('installAgent(app,');
	assert.ok(auth >= 0 && maintenance > auth && agent > maintenance, 'mount order auth -> maintenance -> agent');
	assert.match(server, /envDisabled: process\.env\.AGENT_ENABLED === '0'/);
	assert.match(server, /fullFamily: false/);
	assert.match(server, /url: process\.env\.AGENT_URL \|\| 'http:\/\/127\.0\.0\.1:49374'/);
});

test('the assistant is off unless agent.json, the env override and the kill switch allow it', () => {
	assert.match(gateway, /const enabledNow = \(\) => !killSwitch\(\) && !envDisabled && config\.enabled === true/);
	assert.match(gateway, /const killSwitch = \(\) => existsSync\(killFile\)/);
	assert.match(gateway, /agent-disabled/);
	assert.match(gateway, /const configFile = path\.join\(directory, 'agent\.json'\)/);
	assert.match(gateway, /readJson\(configFile, \{ enabled: false \}\)/);
	assert.match(gateway, /app\.get\('\/api\/agent\/config'/);
	assert.match(gateway, /app\.post\('\/api\/agent\/config'/);
	assert.match(gateway, /audit\(req, 'agent_config'/);
	assert.doesNotMatch(gateway, /agent-config\.json/);
});

test('viewer sessions are narrowed in the gateway, not just the config', () => {
	assert.match(gateway, /export const VIEWER_RULES/);
	assert.match(gateway, /action: 'shell', resource: '\*', effect: 'deny'/);
	assert.match(gateway, /action: 'edit', resource: '\*', effect: 'deny'/);
	assert.match(gateway, /action: 'subagent', resource: '\*', effect: 'deny'/);
	assert.match(gateway, /\{ action: 'read', resource: '\*auth-data\*', effect: 'deny' \}/);
	assert.match(gateway, /permissions: VIEWER_RULES/);
});

test('the permission reply uses the V2 decision field upstream', () => {
	assert.match(gateway, /client\.reply\(sessionID, requestID, decision\)/);
	assert.match(readFileSync(new URL('../agent-client.mjs', import.meta.url), 'utf8'), /\{ decision \}/);
});

test('the settings page has one assistant toggle and the page is branded', () => {
	assert.match(settings, /id="assistantSettings"/);
	assert.match(settings, /id="assistantSetupLink"/);
	assert.match(settings, /id="assistantMessage"/);
	assert.match(settings, /href="\/agent"/);
	assert.match(settings, /settings-agent\.js/);
	assert.match(settings, /Off by default/);
	const settingsAgent = readFileSync(new URL('../public/settings-agent.js', import.meta.url), 'utf8');
	assert.match(settingsAgent, /\/api\/agent\/config/);
	assert.match(settingsAgent, /killSwitch/);
	assert.match(page, /TELLYBOX ASSISTANT/);
	assert.match(page, /id="composer"/);
	assert.match(page, /src="\/agent\.js"/);
});

test('the runtime config keeps git upload denied and family read-only', () => {
	const parsed = JSON.parse(config);
	assert.equal(parsed.default_agent, 'admin');
	assert.ok(parsed.policies.some(rule => rule.action === 'tool.use' && /git push/.test(rule.resource) && rule.effect === 'deny'));
	assert.ok(parsed.policies.some(rule => rule.action === 'tool.use' && /git remote/.test(rule.resource) && rule.effect === 'deny'));
	assert.ok(parsed.policies.some(rule => rule.action === 'tool.use' && /^shell:gh /.test(rule.resource) && rule.effect === 'deny'));
	assert.ok(parsed.policies.some(rule => rule.action === 'mcp.use' && rule.resource === 'tellybox' && rule.effect === 'allow'));
	assert.equal(parsed.agents.admin.mode, 'primary');
	assert.equal(parsed.agents.family.mode, 'primary');
	assert.ok(parsed.agents.family.permissions.some(rule => rule.action === '*' && rule.effect === 'deny'));
	assert.ok(parsed.agents.family.permissions.some(rule => rule.action === 'external_directory' && rule.effect === 'deny'));
	assert.ok(parsed.agents.family.permissions.some(rule => rule.action === 'tellybox_*' && rule.effect === 'allow'));
	assert.ok(parsed.agents.family.permissions.some(rule => rule.action === 'tellybox_playback_diagnose' && rule.effect === 'deny'));
	for (const action of ['read', 'glob', 'grep']) {
		assert.equal(parsed.agents.family.permissions.some(rule => rule.action === action && rule.effect === 'allow'), false, 'family must not get ' + action);
	}
	assert.equal(parsed.mcp.servers.tellybox.type, 'remote');
	assert.match(parsed.mcp.servers.tellybox.url, /\/api\/agent\/mcp$/);
});

test('the prompts use typed tools, avoid direct HTTP and deny environ plus diagnose to family', () => {
	const parsed = JSON.parse(config);
	assert.match(parsed.agents.admin.system, /tellybox_\* typed tools/);
	assert.match(parsed.agents.admin.system, /Never call Tellybox, Jellyfin, Dispatcharr/);
	assert.match(parsed.agents.admin.system, /Do not use shell for data collection/);
	assert.match(parsed.agents.admin.system, /playback_diagnose/);
	assert.match(parsed.agents.admin.system, /users_status/);
	assert.match(parsed.agents.admin.system, /uniqueSizeBytes/);
	assert.match(parsed.agents.admin.system, /Never probe endpoints with curl or wget/);
	assert.match(parsed.agents.family.system, /Never probe endpoints with curl or wget/);
	for (const resource of ['*curl*', '*wget*']) {
		assert.ok(parsed.permissions.some(rule => rule.action === 'shell' && rule.resource === resource && rule.effect === 'deny'), resource);
		assert.ok(parsed.policies.some(rule => rule.action === 'tool.use' && rule.resource === 'shell:' + resource && rule.effect === 'deny'), 'policy ' + resource);
	}
	assert.match(parsed.agents.family.system, /tellybox_\* typed tools/);
	for (const agent of ['admin', 'family']) {
		assert.ok(parsed.agents[agent].permissions.some(rule => rule.action === 'read' && /proc\*environ/.test(rule.resource)), agent + ' environ read deny');
	}
	assert.ok(parsed.agents.admin.permissions.some(rule => rule.action === 'shell' && /proc\*environ/.test(rule.resource)), 'admin environ shell deny');
	const tools = readFileSync(new URL('../agent-tools.mjs', import.meta.url), 'utf8');
	assert.match(tools, /define\('watching_now'/);
	assert.match(tools, /define\('playback_diagnose'/);
	assert.match(tools, /activity\?\.snapshot/);
	assert.match(tools, /uploadLimit/);
	assert.match(tools, /relayStatus/);
	const agentHtml = readFileSync(new URL('../public/agent.html', import.meta.url), 'utf8');
	assert.match(agentHtml, /agent-markdown\.js/);
});

test('the secure compose is the default and the Tellybox override wires the aliases', () => {
	const userConfig = JSON.parse(readFileSync(new URL('../../deploy/agent/opencode-user.json', import.meta.url), 'utf8'));
	assert.equal(userConfig.agents.family.permissions.some(rule => ['read', 'glob', 'grep'].includes(rule.action) && rule.effect === 'allow'), false, 'opencode-user family config must match the secure source');
	const compose = readFileSync(new URL('../../deploy/agent/compose.agent.yaml', import.meta.url), 'utf8');
	const direct = readFileSync(new URL('../../deploy/agent/compose.agent.direct.yaml', import.meta.url), 'utf8');
	const override = readFileSync(new URL('../../deploy/agent/compose.tellybox.override.yaml', import.meta.url), 'utf8');
	const agents = readFileSync(new URL('../../deploy/agent/AGENTS.md', import.meta.url), 'utf8');
	assert.match(compose, /internal: true/);
	assert.match(compose, /tellybox-agent-proxy:3128/);
	assert.match(compose, /agent_internal/);
	assert.doesNotMatch(compose, /host\.docker\.internal:host-gateway/);
	assert.match(compose, /host\.docker\.internal:0\.0\.0\.0/);
	assert.match(direct, /UNSAFE DEV ONLY/);
	assert.match(override, /aliases:\s*\n\s*- jserver/);
	assert.match(override, /AGENT_URL: http:\/\/tellybox-agent:49374/);
	assert.match(override, /tellybox_agent_internal/);
	assert.match(agents, /Use the `tellybox_\*` typed tools for all data/);
	assert.match(agents, /Do not use shell for data collection/);
	assert.doesNotMatch(agents, /Dispatcharr Postgres/);
});

test('the compose inline config matches opencode.json and carries the hard denies', () => {
	const fileConfig = JSON.parse(config);
	delete fileConfig.$schema;
	for (const name of ['compose.agent.yaml', 'compose.agent.direct.yaml']) {
		const compose = readFileSync(new URL(`../../deploy/agent/${name}`, import.meta.url), 'utf8');
		const match = /OPENCODE_CONFIG_CONTENT: \|\n\s+([^\n]+)/.exec(compose);
		assert.ok(match, name + ' has an inline config');
		const inline = JSON.parse(match[1]);
		assert.deepEqual(inline, fileConfig, name + ' inline config drifted from opencode.json');
		for (const resource of ['*curl*', '*wget*']) {
			assert.ok(inline.permissions.some(rule => rule.action === 'shell' && rule.resource === resource && rule.effect === 'deny'), name + ' ' + resource);
		}
		assert.match(inline.agents.admin.system, /users_status/);
		assert.match(inline.agents.admin.system, /uniqueSizeBytes/);
		assert.match(inline.agents.admin.system, /Never probe endpoints with curl or wget/);
	}
});

test('the typed read tools are mounted before the auth gate and resolve lazily', () => {
	const mcp = server.indexOf('installAgentMcp(app,');
	const auth = server.indexOf('installAuth(app,');
	assert.ok(mcp >= 0 && auth > mcp, 'the tool door is registered before the auth gate');
	assert.match(server, /let agentTools = null;/);
	assert.match(server, /agentTools = createAgentTools\(\{/);
	assert.match(server, /token: process\.env\.AGENT_TOOL_TOKEN/);
	assert.match(server, /audit: \(event, meta\) => activity\.record\(event/);
});

test('the Dispatcharr read surface is a fixed allowlist, not a raw passthrough', () => {
	const dispatcharr = readFileSync(new URL('../dispatcharr.mjs', import.meta.url), 'utf8');
	assert.match(dispatcharr, /const READ_ROUTES = \[/);
	assert.match(dispatcharr, /return \{channels,api,read,/);
	assert.doesNotMatch(dispatcharr, /read\(route\).*fetch\(route\)/);
});

test('the read tools contain no SQL, raw URL fetch or credential read', () => {
	const tools = readFileSync(new URL('../agent-tools.mjs', import.meta.url), 'utf8');
	assert.doesNotMatch(tools, /from 'pg'|require\('pg'\)/);
	assert.doesNotMatch(tools, /\bSELECT\b|\bDROP\b|\bDELETE\b|\bUPDATE\b/);
	assert.doesNotMatch(tools, /auth-data\/qbittorrent\.json|auth-data\/seerr\.json/);
	assert.match(tools, /configured: false/);
	assert.match(tools, /insightsFile/);
});

test('the canonical setup surface has the assistant card and bridge route', () => {
	const html = readFileSync(new URL('../homelab/public/index.html', import.meta.url), 'utf8');
	const setup = readFileSync(new URL('../homelab/public/setup.js', import.meta.url), 'utf8');
	const admin = readFileSync(new URL('../homelab/admin.mjs', import.meta.url), 'utf8');
	assert.match(html, /id="agentPanel"/);
	assert.match(html, /id="agentEnabled"/);
	assert.match(html, /id="agentDescription"/);
	assert.match(html, /id="agentTest"/);
	assert.match(html, /deepseek\/deepseek-flash/);
	assert.match(setup, /request\('agent'\)/);
	assert.match(setup, /request\('agent', \{ enabled:/);
	assert.match(admin, /app\.get\('\/api\/setup\/agent'/);
	assert.match(admin, /app\.post\('\/api\/setup\/agent'/);
	assert.match(admin, /The main Tellybox gateway is not running/);
	assert.match(admin, /agentFile = path\.join\(directory, 'access', 'agent\.json'\)/);
});

test('the local daily budget is configured and audited as a number', () => {
	assert.match(gateway, /AGENT_DAILY_BUDGET_USD/);
	assert.match(gateway, /dailyBudgetUsd = Number\(process\.env\.AGENT_DAILY_BUDGET_USD \|\| 5\)/);
	assert.match(gateway, /async function budgetCheck/);
	assert.match(gateway, /audit\(req, 'cost', \{ cost: delta \}\)/);
});

test('the default model is DeepSeek and Ollama is an optional profile', () => {
	assert.equal(JSON.parse(config).model, 'deepseek/deepseek-flash');
	assert.equal('ollama' in (JSON.parse(config).providers || {}), false);
	const optional = JSON.parse(readFileSync(new URL('../../deploy/agent/opencode.ollama.json', import.meta.url), 'utf8'));
	assert.equal(optional.model, 'ollama/qwen3:4b');
});
