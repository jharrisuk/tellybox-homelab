import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { installAuth } from '../auth.mjs';
import { createPeople, allCapabilities, accessPresets, resolveAccessPreset } from '../people.mjs';
import { createActivity } from '../activity.mjs';

const EMAIL = 'viewer@example.test';
const PERSON_ID = 'a'.repeat(32);
const day = 86400000;

function seedDirectory(t) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-web-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'people.json'), JSON.stringify({
		users: { [PERSON_ID]: { id: PERSON_ID, email: EMAIL, name: EMAIL, status: 'approved', created: 1 } },
		sessions: {}, devices: {}, challenges: {}, secret: 'b'.repeat(64)
	}));
	return directory;
}

test('manage applies presets and combined access changes', t => {
	const directory = seedDirectory(t);
	const now = Date.UTC(2026, 0, 1, 12);
	const people = createPeople(directory, { clock: () => now });
	let user = people.list().people[0];
	assert.equal(user.expiry, null);
	assert.deepEqual(user.capabilities, allCapabilities);

	people.manage({ id: PERSON_ID, action: 'preset', preset: 'kids' });
	user = people.list().people[0];
	assert.equal(user.expiry, null);
	assert.deepEqual(user.capabilities, { live: true, vod: true, local: true, recordings: false });

	people.manage({ id: PERSON_ID, action: 'preset', preset: 'guest' });
	user = people.list().people[0];
	assert.equal(user.expiry, now + 7 * day);
	assert.deepEqual(user.capabilities, { live: true, vod: true, local: false, recordings: false });
	assert.equal(user.expired, false);

	// The combined action applies the preset first, then explicit overrides.
	people.manage({ id: PERSON_ID, action: 'access', preset: 'adult', expiry: now - 1000, capabilities: { recordings: false } });
	user = people.list().people[0];
	assert.equal(user.expiry, now - 1000);
	assert.deepEqual(user.capabilities, { live: true, vod: true, local: true, recordings: false });
	assert.equal(user.expired, true);

	people.manage({ id: PERSON_ID, action: 'access', expiry: null, capabilities: { live: false } });
	user = people.list().people[0];
	assert.equal(user.expiry, null);
	assert.deepEqual(user.capabilities, { live: false, vod: true, local: true, recordings: false });
	assert.equal(user.expired, false);

	assert.throws(() => people.manage({ id: PERSON_ID, action: 'preset', preset: 'nope' }), /preset/i);
	assert.throws(() => people.manage({ id: PERSON_ID, action: 'access', preset: 'nope' }), /preset/i);
	assert.throws(() => people.manage({ id: PERSON_ID, action: 'access', capabilities: { live: 'yes' } }), /on or off/i);
	assert.deepEqual(Object.keys(accessPresets), ['family', 'kids', 'guest', 'adult']);
	assert.deepEqual(resolveAccessPreset('guest', now), { expiry: now + 7 * day, capabilities: { live: true, vod: true, local: false, recordings: false } });
});

test('the owner exemption is identity-based and never widens to other people', t => {
	const directory = seedDirectory(t);
	const now = Date.UTC(2026, 0, 1, 12);
	const byEmail = createPeople(directory, { clock: () => now, ownerEmail: EMAIL });
	assert.equal(byEmail.isOwner(PERSON_ID), true);
	assert.equal(byEmail.isOwner('b'.repeat(32)), false);
	const byId = createPeople(directory, { clock: () => now, ownerPersonId: PERSON_ID });
	assert.equal(byId.isOwner(PERSON_ID), true);
	// The configured email sender is the default owner identity.
	writeFileSync(path.join(directory, 'email.json'), JSON.stringify({ enabled: true, key: '', from: EMAIL }));
	const byConfiguredSender = createPeople(directory, { clock: () => now });
	assert.equal(byConfiguredSender.isOwner(PERSON_ID), true);
	// An explicit owner email that does not match must not fall back to the sender.
	const explicit = createPeople(directory, { clock: () => now, ownerEmail: 'someone-else@example.test' });
	assert.equal(explicit.isOwner(PERSON_ID), false);
});

test('the people admin route saves expiry, capabilities and presets and lists expired accounts', async t => {
	const directory = seedDirectory(t);
	const now = 1_700_000_000_000;
	const audit = createActivity(directory);
	const app = express();
	app.use(express.json());
	const server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
	t.after(() => { server.closeAllConnections?.(); server.close(); });
	installAuth(app, {
		directory, publicDirectory: path.resolve('public'),
		localPort: server.address().port, localHosts: ['127.0.0.1'], localNetworks: ['127.0.0.0/8'],
		clock: () => now, audit
	});
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message || 'Request failed.' }));
	const base = `http://127.0.0.1:${server.address().port}`;
	const request = (route, body) => fetch(base + route, {
		method: body === undefined ? 'GET' : 'POST',
		headers: body === undefined ? {} : { 'Content-Type': 'application/json', Origin: base },
		body: body === undefined ? undefined : JSON.stringify(body)
	});

	const guest = await request('/api/people', { id: PERSON_ID, action: 'access', preset: 'guest' });
	assert.equal(guest.status, 200);
	let person = (await (await request('/api/people')).json()).people[0];
	assert.equal(person.expiry, now + 7 * day);
	assert.deepEqual(person.capabilities, { live: true, vod: true, local: false, recordings: false });
	assert.equal(person.expired, false);

	const expired = await request('/api/people', { id: PERSON_ID, action: 'access', expiry: now - 1, capabilities: { live: true, vod: true, local: true, recordings: false } });
	assert.equal(expired.status, 200);
	person = (await (await request('/api/people')).json()).people[0];
	assert.equal(person.expired, true);
	assert.equal(person.status, 'approved', 'status and expiry are separate states');
	assert.deepEqual(person.capabilities, { live: true, vod: true, local: true, recordings: false });

	const bad = await request('/api/people', { id: PERSON_ID, action: 'preset', preset: 'unknown' });
	assert.equal(bad.status, 400);
	assert.match((await bad.json()).error, /preset/i);

	// Account changes are auditable and filterable as account activity.
	const activity = await (await request('/api/activity?type=account&user=person:' + PERSON_ID)).json();
	const accessEvent = activity.recent.find(entry => entry.type === 'person_access_changed' && entry.after?.expiry === now - 1);
	assert.ok(accessEvent, 'the combined access change is in the account activity view');
	assert.equal(accessEvent.action, 'access');
	assert.equal(accessEvent.targetPersonId, PERSON_ID);
	assert.equal(accessEvent.targetEmail, EMAIL);
	assert.equal(accessEvent.local, true, 'the local actor is recorded');
	assert.equal(accessEvent.before.expiry, now + 7 * day);
	assert.deepEqual(accessEvent.after.capabilities, { live: true, vod: true, local: true, recordings: false });

	const status = await (await request('/api/auth/status')).json();
	assert.equal(status.telegram, false, 'the login page only reveals Telegram when the server enables it');
});

test('manage records actor, target and before/after for every account change', async t => {
	const directory = seedDirectory(t);
	const now = Date.UTC(2026, 0, 1, 12);
	const events = [], messages = [];
	const people = createPeople(directory, {
		clock: () => now,
		audit: { record: (type, identity, details) => events.push({ type, identity, details }) },
		deliver: async message => messages.push(message)
	});
	const actor = { personId: 'c'.repeat(32), personName: 'Admin person', local: true };
	const last = () => events.at(-1);

	people.manage({ id: PERSON_ID, action: 'expiry', expiry: now + 1000 }, actor);
	let event = last();
	assert.equal(event.type, 'person_expiry_changed');
	assert.equal(event.identity.personId, actor.personId);
	assert.equal(event.details.targetPersonId, PERSON_ID);
	assert.equal(event.details.targetEmail, EMAIL);
	assert.equal(event.details.action, 'expiry');
	assert.equal(event.details.before.expiry, null);
	assert.equal(event.details.after.expiry, now + 1000);

	people.manage({ id: PERSON_ID, action: 'capabilities', capabilities: { recordings: false } }, actor);
	event = last();
	assert.equal(event.type, 'person_capabilities_changed');
	assert.equal(event.details.before.capabilities.recordings, true);
	assert.equal(event.details.after.capabilities.recordings, false);

	people.manage({ id: PERSON_ID, action: 'preset', preset: 'kids' }, actor);
	event = last();
	assert.equal(event.type, 'person_preset_applied');
	assert.equal(event.details.preset, 'kids');

	people.manage({ id: PERSON_ID, action: 'access', preset: 'guest', capabilities: { recordings: true } }, actor);
	event = last();
	assert.equal(event.type, 'person_access_changed');
	assert.equal(event.details.preset, 'guest');
	assert.equal(event.details.after.capabilities.recordings, true);
	assert.equal(event.details.after.expiry, now + 7 * day);

	const deviceId = 'd'.repeat(32);
	people.manage({ id: PERSON_ID, action: 'device', deviceId }, actor);
	event = last();
	assert.equal(event.type, 'person_device_linked');
	assert.equal(event.details.targetDeviceId, deviceId);
	assert.equal(event.details.linkedPersonId, PERSON_ID);

	people.manage({ action: 'unlink', deviceId }, actor);
	event = last();
	assert.equal(event.type, 'person_device_unlinked');
	assert.equal(event.details.targetPersonId, PERSON_ID);
	assert.equal(event.details.previousPersonId, PERSON_ID);
	assert.equal(event.details.after.status, 'approved');

	people.manage({ id: PERSON_ID, action: 'telegram', telegramUsername: '@Admin_User', loginChannel: 'telegram' }, actor);
	event = last();
	assert.equal(event.type, 'person_telegram_changed');
	assert.equal(event.details.before.loginChannel, 'email');
	assert.equal(event.details.after.loginChannel, 'telegram');
	assert.equal(event.details.after.telegramUsername, 'Admin_User');

	people.manage({ id: PERSON_ID, action: 'rename', name: 'Household Guest' }, actor);
	event = last();
	assert.equal(event.type, 'person_renamed');
	assert.equal(event.details.before.name, EMAIL);
	assert.equal(event.details.after.name, 'Household Guest');

	people.manage({ id: PERSON_ID, action: 'revoke' }, actor);
	event = last();
	assert.equal(event.type, 'person_revoked');
	assert.equal(event.details.before.status, 'approved');
	assert.equal(event.details.after.status, 'revoked');

	// Approving an expired account clears the past date so the email is true.
	people.manage({ id: PERSON_ID, action: 'expiry', expiry: now - 1000 }, actor);
	const approved = await people.manage({ id: PERSON_ID, action: 'approve' }, actor);
	assert.equal(approved.expiryCleared, true);
	event = last();
	assert.equal(event.type, 'person_approved');
	assert.equal(event.details.before.expiry, now - 1000);
	assert.equal(event.details.after.expiry, null);
	assert.equal(event.details.after.status, 'approved');
	assert.equal(event.details.expiryCleared, true);
	assert.equal(people.list().people[0].expired, false);
	assert.match(messages.at(-1).subject, /You can now watch Tellybox/);

	people.manage({ id: PERSON_ID, action: 'remove' }, actor);
	event = last();
	assert.equal(event.type, 'person_removed');
	assert.equal(event.details.before.status, 'approved');
	assert.equal(event.details.after, null);
	assert.equal(people.list().people.length, 0);
});

test('approving a pending expired account clears the date before the email is sent', async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-account-approve-expired-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const now = Date.UTC(2026, 0, 1, 12);
	writeFileSync(path.join(directory, 'people.json'), JSON.stringify({
		users: { [PERSON_ID]: { id: PERSON_ID, email: EMAIL, name: EMAIL, status: 'pending', created: 1, expiry: now - 1 } },
		sessions: {}, devices: {}, challenges: {}, secret: 'b'.repeat(64)
	}));
	const messages = [];
	const people = createPeople(directory, { clock: () => now, deliver: async message => messages.push(message) });
	const approved = await people.manage({ id: PERSON_ID, action: 'approve' });
	assert.equal(approved.expiryCleared, true);
	const user = people.list().people[0];
	assert.equal(user.status, 'approved');
	assert.equal(user.expiry, null);
	assert.equal(user.expired, false);
	assert.equal(messages.length, 1);
	assert.match(messages[0].subject, /You can now watch Tellybox/);
	assert.match(messages[0].text, /access has been approved/);
});