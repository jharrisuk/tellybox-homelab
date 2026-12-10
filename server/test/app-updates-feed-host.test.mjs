/*
 * The feed may name an explicitly configured alias host when the caller used it,
 * so an installation still on the previous hostname keeps updating. Anything not
 * in the allowlist is ignored and the configured origin is used instead.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installAppUpdates } from '../app-updates.mjs';

const PACKAGE = 'uk.co.jimbos.jserver';
const FLAVOURS = ['phone', 'tv'];
const PUBLIC = 'https://tellybox.online';
const LEGACY = 'https://legacy.example.test';

function feed(version, code) {
	const entries = {};
	for (const flavour of FLAVOURS) {
		entries[flavour] = {
			package: PACKAGE,
			flavour,
			versionName: version,
			versionCode: code,
			bytes: 3,
			sha256: 'a'.repeat(64),
			url: LEGACY + '/app-updates/Tellybox-' + flavour + '-' + version + '.apk',
		};
	}
	return entries;
}

async function ask(t, { host, aliases }) {
	const previous = {
		PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN,
		TELLYBOX_APP_EDITION: process.env.TELLYBOX_APP_EDITION,
		PUBLIC_ORIGIN_ALIASES: process.env.PUBLIC_ORIGIN_ALIASES,
	};
	process.env.TELLYBOX_APP_EDITION = 'personal';
	process.env.PUBLIC_ORIGIN = PUBLIC;
	process.env.PUBLIC_ORIGIN_ALIASES = aliases;
	const directory = await mkdtemp(path.join(tmpdir(), 'tellybox-feed-alias-'));
	await writeFile(path.join(directory, 'latest.json'), JSON.stringify(feed('0.26.69', 123)));
	const app = express();
	installAppUpdates(app, directory);
	const server = app.listen(0, '127.0.0.1');
	await new Promise(resolve => server.once('listening', resolve));
	t.after(async () => {
		await new Promise(resolve => server.close(resolve));
		await rm(directory, { recursive: true, force: true });
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const port = server.address().port;
	const body = await new Promise((resolve, reject) => {
		const request = http.request({ host: '127.0.0.1', port, path: '/app-updates/latest.json', headers: { Host: host } }, response => {
			let text = '';
			response.setEncoding('utf8');
			response.on('data', chunk => { text += chunk; });
			response.on('end', () => resolve(text));
		});
		request.on('error', reject);
		request.end();
	});
	return JSON.parse(body);
}

const ALIASES = LEGACY + ',' + PUBLIC;

test('the configured legacy host names itself', async t => {
	const json = await ask(t, { host: 'legacy.example.test', aliases: ALIASES });
	assert.equal(json.phone.url, LEGACY + '/app-updates/Tellybox-phone-0.26.69.apk');
});

test('the current public host names itself', async t => {
	const json = await ask(t, { host: 'tellybox.online', aliases: ALIASES });
	assert.equal(json.phone.url, PUBLIC + '/app-updates/Tellybox-phone-0.26.69.apk');
});

test('an injected host outside the allowlist still gets the configured origin', async t => {
	const json = await ask(t, { host: 'old.example.test', aliases: ALIASES });
	assert.equal(json.phone.url, PUBLIC + '/app-updates/Tellybox-phone-0.26.69.apk');
});

test('with no aliases configured the configured origin is always used', async t => {
	const json = await ask(t, { host: 'legacy.example.test', aliases: '' });
	assert.equal(json.phone.url, PUBLIC + '/app-updates/Tellybox-phone-0.26.69.apk');
});
