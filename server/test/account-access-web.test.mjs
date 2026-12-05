import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { allCapabilities } from '../people.mjs';

const day = 86400000;

test('web access helpers format expiry, capability summaries and presets', () => {
	const source = readFileSync(new URL('../public/people-directory.js', import.meta.url), 'utf8');
	const block = source.slice(0, source.indexOf('let peopleDirectory'));
	const context = vm.createContext({ Date, Number, String, Object, Error });
	vm.runInContext(block + '\n;globalThis.__access = { capabilitySummary, accessExpiryDate, accessExpiryValue, accessExpiryLabel, accessState, accessPreset };', context);
	const access = context.__access;

	assert.match(access.capabilitySummary(allCapabilities), /All features allowed/);
	assert.match(access.capabilitySummary({ live: true, vod: true, local: false, recordings: false }), /Hidden: Local content, Recordings/);
	assert.equal(access.capabilitySummary({ live: false, vod: false, local: false, recordings: false }), 'No content features allowed.');

	const expiry = new Date(2026, 11, 31, 23, 59, 59, 999).getTime();
	assert.equal(access.accessExpiryDate(expiry), '2026-12-31');
	assert.equal(access.accessExpiryValue('2026-12-31', false), expiry);
	assert.equal(access.accessExpiryValue('', true), null);
	assert.throws(() => access.accessExpiryValue('2026-02-31', false), /valid expiry/i);
	assert.equal(access.accessExpiryLabel(null), 'Never expires');
	assert.match(access.accessExpiryLabel(expiry - 10 * day, true), /^Expired on /);
	assert.equal(access.accessState({ status: 'approved', expired: true }), 'expired');

	const guest = access.accessPreset('guest', 1000);
	assert.equal(guest.expiry, 1000 + 7 * day);
	assert.deepEqual(JSON.parse(JSON.stringify(guest.capabilities)), { live: true, vod: true, local: false, recordings: false });
	assert.equal(access.accessPreset('missing', 1000), null);
});

test('settings and account dialog expose expiry, presets, capabilities and expired filtering', () => {
	const html = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8');
	assert.match(html, /id="expiredCount"/);
	assert.match(html, /<option value="expired">Expired<\/option>/);
	const source = readFileSync(new URL('../public/people-directory.js', import.meta.url), 'utf8');
	for (const marker of ["action: 'access'", 'accessPreset', 'accessExpiryValue', 'accessCapability-', 'Expired', 'expiredCount', 'capabilitySummary', 'applyGuestDownloadPolicy', 'expiryCleared', 'account-expired-note']) assert.ok(source.includes(marker), marker);
	assert.ok(!source.includes("action: 'expiry'"), 'the dialog saves one combined access action');
});

test('the activity view has an account-changes filter and labels account audit events', () => {
	const html = readFileSync(new URL('../public/activity.html', import.meta.url), 'utf8');
	assert.match(html, /<option value="account">Account changes<\/option>/);
	const source = readFileSync(new URL('../public/activity.js', import.meta.url), 'utf8');
	for (const marker of ['person_access_changed', 'person_approved', 'person_revoked', 'person_removed', 'targetPersonName', 'accessSnapshotText']) assert.ok(source.includes(marker), marker);
});
