import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultTelegramReports, materialize, validateConfig } from '../homelab/config.mjs';
import { createApplyController } from '../homelab/apply.mjs';

const TOKEN = '123456789:' + 'A'.repeat(24);

function directory(t) {
	const dir = mkdtempSync(path.join(tmpdir(), 'tellybox-config-backcompat-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// The shape written by 0.26.116: every service block that existed then, no
// services.telegram block, and a production-shaped network configuration.
const pre117 = () => ({
	version: 1,
	revision: 14,
	apps: { edition: 'personal', packageName: 'com.example.tellybox' },
	network: {
		publicOrigin: 'https://tellybox.example.com',
		localOrigin: 'http://192.0.2.10:8082',
		assetCdnOrigin: 'https://assets.tellyboxapp.com',
		localNetworks: ['192.0.2.0/24'],
		localHosts: ['192.0.2.10', 'localhost', '127.0.0.1'],
		trustedProxies: ['198.51.100.2', '198.51.100.5', '198.51.100.6'],
		homeTrustedProxy: '198.51.100.5,198.51.100.6',
		homeIpEndpoint: 'https://tellybox.example.com/relay-client-ip',
		clientIpHeader: 'cf-connecting-ip'
	},
	services: {
		jellyfin: { enabled: true, onThisServer: true, manualUrl: 'http://192.0.2.10:8096', url: 'http://192.0.2.10:8096', key: 'fixture-key', userId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
		dispatcharr: { enabled: true, onThisServer: false, manualUrl: 'http://192.0.2.20:9191', url: 'http://192.0.2.20:9191', key: 'fixture-key', live: true, vod: true, recordings: true, catchup: true, relayMetadataUrl: 'http://relay.example.com:9191', relayUrl: 'http://host.containers.internal:19192', execution: 'main', location: 'anotherServer' },
		seerr: { enabled: false },
		sonarr: { enabled: false },
		radarr: { enabled: false },
		opensubtitles: { enabled: false },
		introdb: { enabled: true, minSubmissions: 1 },
		resend: { enabled: false },
		pushGateway: { enabled: false },
		firebase: { enabled: false }
	}
});

test('a pre-0.26.117 configuration validates with Telegram disabled', t => {
	const raw = pre117();
	assert.equal(Object.hasOwn(raw.services, 'telegram'), false);
	const checked = validateConfig(raw, { ...raw, revision: raw.revision - 1 });
	assert.equal(checked.revision, raw.revision);
	assert.equal(checked.services.telegram.enabled, false);
	assert.equal(checked.services.telegram.token, '');
	assert.equal(checked.services.telegram.username, '');
	assert.deepEqual(checked.services.telegram.reports, defaultTelegramReports());

	const env = materialize(checked, directory(t));
	assert.deepEqual(JSON.parse(readFileSync(path.join(env.AUTH_DIR, 'telegram-login.json'), 'utf8')), { enabled: false });
});

test('a partially migrated Telegram block keeps safe defaults', () => {
	const raw = pre117();
	raw.services.telegram = { reports: { frequency: 'hourly', quietHours: { start: '22:00' } } };
	const checked = validateConfig(raw);
	assert.equal(checked.services.telegram.enabled, false);
	assert.equal(checked.services.telegram.token, '');
	assert.equal(checked.services.telegram.username, '');
	assert.deepEqual(checked.services.telegram.reports, {
		enabled: true, frequency: 'hourly', onFailure: true, expiryWarnings: true,
		quietHours: { start: '22:00', end: null }
	});
});

test('the launch path boots an applied file that predates Telegram', async t => {
	const dir = directory(t);
	const raw = pre117();
	writeFileSync(path.join(dir, 'applied-configuration.json'), JSON.stringify(raw));
	const started = [];
	const controller = createApplyController({
		directory: dir,
		stop: async () => {},
		start: async env => { started.push(env); return {}; },
		ready: async () => {}
	});

	await controller.boot();
	assert.equal(started.length, 1);
	assert.equal(started[0].HOMELAB, '1');
	assert.equal(controller.status().appliedRevision, raw.revision);
	assert.equal(controller.status().startupError, undefined);

	const saved = JSON.parse(readFileSync(path.join(dir, 'applied-configuration.json'), 'utf8'));
	assert.equal(saved.services.telegram.enabled, false);
	assert.deepEqual(saved.services.telegram.reports, defaultTelegramReports());
});

test('Telegram enabled needs a boolean and a token', () => {
	const on = pre117();
	on.services.telegram = { enabled: true, token: TOKEN, username: 'tellybox_login_bot' };
	assert.equal(validateConfig(on).services.telegram.enabled, true);

	const wrongType = pre117();
	wrongType.services.telegram = { enabled: 'yes' };
	assert.throws(() => validateConfig(wrongType), /Choose whether Telegram sign-in is enabled\./);
});

test('an invalid applied file does not crash the controller or overwrite the file', async t => {
	const dir = directory(t);
	const raw = pre117();
	raw.services.telegram = { enabled: 'yes' };
	const file = path.join(dir, 'applied-configuration.json');
	const serialized = JSON.stringify(raw);
	writeFileSync(file, serialized);
	let starts = 0;
	const errors = [];
	const controller = createApplyController({
		directory: dir,
		stop: async () => {},
		start: async () => { starts++; return {}; },
		ready: async () => {},
		log: { error: message => errors.push(message) }
	});

	assert.match(controller.status().startupError, /Choose whether Telegram sign-in is enabled/);
	await controller.boot();
	assert.equal(starts, 1, 'media starts with defaults so setup stays reachable');
	assert.equal(readFileSync(file, 'utf8'), serialized, 'the invalid applied file is preserved');
	assert.ok(errors.some(line => /left untouched/.test(line)));
});
