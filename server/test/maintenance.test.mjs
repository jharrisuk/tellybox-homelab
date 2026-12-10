import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	createMaintenance, MAINTENANCE_MESSAGE, MAINTENANCE_SHORT_MESSAGE, MAX_MESSAGE_LENGTH,
	MAX_WARNING_MS, publicState, sessionsForScope, validateWrite
} from '../maintenance.mjs';

const MINUTE = 60000;

function fixture(t) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-maintenance-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

// Deterministic clock and scheduler: the tests advance time and run whatever
// the production timer would have run.
function fakeTimers(start = 1_700_000_000_000) {
	let now = start;
	let sequence = 0;
	const jobs = new Map();
	return {
		clock: () => now,
		now: () => now,
		advance(ms) {
			now += ms;
			for (const [id, job] of [...jobs]) {
				if (job.at <= now) {
					jobs.delete(id);
					job.fn();
				}
			}
		},
		schedule(fn, delay) {
			const id = ++sequence;
			jobs.set(id, { id, fn, at: now + delay, delay });
			return { id, unref() {} };
		},
		cancel(handle) {
			if (handle && jobs.has(handle.id)) jobs.delete(handle.id);
		},
		pending() {
			return [...jobs.values()];
		}
	};
}

function fakeRequest({ path: route = '/', accept = '*/*' } = {}) {
	return { path: route, headers: { accept } };
}

function fakeResponse() {
	return {
		statusCode: 200,
		headers: {},
		body: null,
		setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
		status(code) { this.statusCode = code; return this; },
		type(value) { this.headers['content-type'] = value; return this; },
		send(body) { this.body = body; return this; },
		json(body) { this.headers['content-type'] = 'application/json'; this.body = body; return this; }
	};
}

test('maintenance is off by default and a missing or corrupt file never turns it on', t => {
	const directory = fixture(t);
	const maintenance = createMaintenance({ directory });
	assert.equal(maintenance.read().enabled, false);
	writeFileSync(path.join(directory, 'maintenance.json'), '{not json');
	assert.equal(maintenance.read().enabled, false);
	writeFileSync(path.join(directory, 'maintenance.json'), JSON.stringify({ enabled: 'yes', scope: 'nonsense' }));
	const value = maintenance.read();
	assert.equal(value.enabled, false);
	assert.equal(value.scope, 'both');
	assert.equal(value.startsAt, 0);
	assert.equal(publicState(value).active, false);
});

test('a future startsAt is a warning window, then the same state becomes active', t => {
	const directory = fixture(t);
	const timers = fakeTimers();
	const maintenance = createMaintenance({ directory, clock: timers.clock, schedule: timers.schedule, cancel: timers.cancel });
	const started = timers.now();
	maintenance.write({ enabled: true, scope: 'remote', startsAt: started + 10 * MINUTE });

	const warning = publicState(maintenance.read(), timers.now());
	assert.deepEqual(warning, {
		enabled: true,
		active: false,
		scope: 'remote',
		startsAt: started + 10 * MINUTE,
		remainingMs: 10 * MINUTE,
		message: MAINTENANCE_MESSAGE,
		updatedAt: started
	});
	assert.equal(timers.pending().length, 1, 'the warning arms exactly one timer');
	assert.equal(timers.pending()[0].delay, 10 * MINUTE);

	timers.advance(4 * MINUTE);
	assert.equal(publicState(maintenance.read(), timers.now()).remainingMs, 6 * MINUTE, 'the countdown is live');

	timers.advance(6 * MINUTE);
	const active = publicState(maintenance.read(), timers.now());
	assert.equal(active.active, true);
	assert.equal(active.remainingMs, 0);
	assert.equal(active.startsAt, started + 10 * MINUTE, 'the scheduled timestamp is kept');
});

test('warning serves normally; only active refuses, and only the chosen scope', t => {
	const directory = fixture(t);
	const timers = fakeTimers();
	const maintenance = createMaintenance({ directory, clock: timers.clock, schedule: timers.schedule, cancel: timers.cancel });
	const gate = maintenance.middleware({ classify: req => req.kind, admin: req => req.admin === true });
	const run = (kind, admin = false, route = '/') => {
		const response = fakeResponse();
		let nextCalled = false;
		gate({ ...fakeRequest({ path: route }), kind, admin }, response, () => { nextCalled = true; });
		return { response, nextCalled };
	};

	maintenance.write({ enabled: true, scope: 'remote', startsAt: timers.now() + 10 * MINUTE });
	assert.equal(run('remote').nextCalled, true, 'a warning never blocks a remote viewer');
	assert.equal(run('local').nextCalled, true, 'a warning never blocks home');

	timers.advance(10 * MINUTE);
	assert.equal(run('remote').nextCalled, false, 'the remote viewer is blocked at zero');
	assert.equal(run('local').nextCalled, true, 'a remote-only window leaves home alone');
	assert.equal(run('remote', true).nextCalled, true, 'an administrator is never locked out');
});

test('immediate and past start times keep the original instant behaviour', t => {
	const directory = fixture(t);
	const timers = fakeTimers();
	const maintenance = createMaintenance({ directory, clock: timers.clock, schedule: timers.schedule, cancel: timers.cancel });
	maintenance.write({ enabled: true, scope: 'both' });
	assert.equal(publicState(maintenance.read(), timers.now()).active, true, 'no startsAt is immediate');
	assert.equal(timers.pending().length, 0, 'an immediate window arms no timer');

	maintenance.write({ enabled: true, scope: 'both', startsAt: timers.now() - MINUTE });
	assert.equal(publicState(maintenance.read(), timers.now()).active, true, 'a past startsAt stays active');
	assert.equal(timers.pending().length, 0);

	maintenance.write({ enabled: false, scope: 'both', startsAt: timers.now() + MINUTE });
	const off = maintenance.read();
	assert.equal(off.enabled, false);
	assert.equal(off.startsAt, 0, 'turning it off clears the schedule');
	assert.equal(publicState(off, timers.now()).active, false);
	assert.equal(timers.pending().length, 0, 'turning it off cancels the timer');
});

test('a timer armed before a restart is re-armed from the file', t => {
	const directory = fixture(t);
	const first = fakeTimers();
	const started = first.now();
	const activated = [];
	const before = createMaintenance({ directory, clock: first.clock, schedule: first.schedule, cancel: first.cancel, onActivate: state => activated.push(state) });
	before.write({ enabled: true, scope: 'both', startsAt: started + 10 * MINUTE });
	before.dispose();

	// Restart: a new instance with the same clock reads the same file.
	const second = fakeTimers(started + 4 * MINUTE);
	const after = createMaintenance({ directory, clock: second.clock, schedule: second.schedule, cancel: second.cancel, onActivate: state => activated.push(state) });
	assert.equal(second.pending().length, 1, 'the restart re-armed the window');
	assert.equal(second.pending()[0].delay, 6 * MINUTE, 'only the remaining time is scheduled');

	second.advance(6 * MINUTE);
	assert.equal(activated.length, 1);
	assert.equal(activated[0].startsAt, started + 10 * MINUTE);
	assert.equal(publicState(after.read(), second.now()).active, true);
});

test('the timer fires at zero and reports the scope to the stop loop', t => {
	const directory = fixture(t);
	const timers = fakeTimers();
	const activated = [];
	const maintenance = createMaintenance({ directory, clock: timers.clock, schedule: timers.schedule, cancel: timers.cancel, onActivate: state => activated.push(state) });
	maintenance.write({ enabled: true, scope: 'remote', startsAt: timers.now() + MINUTE });

	timers.advance(MINUTE - 1);
	assert.equal(activated.length, 0, 'nothing stops early');
	timers.advance(1);
	assert.equal(activated.length, 1, 'the window activates exactly at zero');
	assert.equal(activated[0].scope, 'remote');

	const sessions = [
		{ id: 'home-1', viewer: { local: true } },
		{ id: 'home-2', viewer: { home: true } },
		{ id: 'remote-1', viewer: {} },
		{ id: 'remote-2', viewer: { local: false } }
	];
	const atHome = session => session.viewer?.local === true || session.viewer?.home === true;
	assert.deepEqual(sessionsForScope(sessions, 'remote', atHome).map(session => session.id), ['remote-1', 'remote-2']);
	assert.deepEqual(sessionsForScope(sessions, 'local', atHome).map(session => session.id), ['home-1', 'home-2']);
	assert.deepEqual(sessionsForScope(sessions, 'both', atHome).map(session => session.id), ['home-1', 'home-2', 'remote-1', 'remote-2']);
});

test('blocked calls get a machine-readable 503 and browsers get the page with the message', t => {
	const directory = fixture(t);
	const timers = fakeTimers();
	const maintenance = createMaintenance({ directory, clock: timers.clock, schedule: timers.schedule, cancel: timers.cancel });
	const gate = maintenance.middleware({ classify: () => 'remote', admin: () => false });
	maintenance.write({ enabled: true, scope: 'both' });

	const api = fakeResponse();
	gate(fakeRequest({ accept: 'application/json' }), api, () => {});
	assert.equal(api.statusCode, 503);
	assert.equal(api.headers['retry-after'], '120');
	assert.equal(api.headers['cache-control'], 'no-store');
	assert.deepEqual(api.body, {
		maintenance: true,
		code: 'MAINTENANCE',
		message: MAINTENANCE_MESSAGE,
		scope: 'both'
	});

	const page = fakeResponse();
	gate(fakeRequest({ accept: 'text/html' }), page, () => {});
	assert.equal(page.statusCode, 503);
	assert.match(String(page.body), /Tellybox is down for maintenance/);
	assert.match(String(page.body), new RegExp(MAINTENANCE_SHORT_MESSAGE.replace('.', '\\.')));
	assert.match(String(page.body), /tellybox-wordmark\.png/);

	maintenance.write({ enabled: true, scope: 'both', message: 'Back at <3pm> & ready' });
	const customPage = fakeResponse();
	gate(fakeRequest({ accept: 'text/html' }), customPage, () => {});
	assert.match(String(customPage.body), /Back at &lt;3pm&gt; &amp; ready/);
	assert.doesNotMatch(String(customPage.body), /Back at <3pm>/);
	const customApi = fakeResponse();
	gate(fakeRequest({ accept: 'application/json' }), customApi, () => {});
	assert.equal(customApi.body.message, 'Back at <3pm> & ready');
});

test('validateWrite accepts immediate or a bounded future start and rejects the rest', () => {
	const now = 1_700_000_000_000;
	assert.deepEqual(validateWrite({ enabled: true, scope: 'both' }, now), {
		ok: true, value: { enabled: true, scope: 'both', startsAt: 0, message: '' }
	});
	assert.equal(validateWrite({ enabled: true, scope: 'both', startsAt: 0 }, now).value.startsAt, 0);
	assert.equal(validateWrite({ enabled: true, scope: 'both', startsAt: now + 5 * MINUTE }, now).value.startsAt, now + 5 * MINUTE);
	assert.equal(validateWrite({ enabled: true, scope: 'both', startsAt: now + MAX_WARNING_MS }, now).ok, true, 'exactly 7 days is allowed');
	assert.equal(validateWrite({ enabled: false, scope: 'both', startsAt: now + 5 * MINUTE }, now).value.startsAt, 0, 'off clears the schedule');
	assert.equal(validateWrite({ enabled: 'yes', scope: 'both' }, now).ok, false);
	assert.equal(validateWrite({ enabled: true, scope: 'everyone' }, now).ok, false);
	assert.equal(validateWrite({ enabled: true, scope: 'both', startsAt: now - 1 }, now).ok, false, 'a past timestamp is not schedulable');
	assert.equal(validateWrite({ enabled: true, scope: 'both', startsAt: now + MAX_WARNING_MS + 1 }, now).ok, false);
	assert.equal(validateWrite({ enabled: true, scope: 'both', startsAt: 'later' }, now).ok, false);
	assert.equal(validateWrite({ enabled: true, scope: 'both', message: 42 }, now).ok, false);
	assert.equal(validateWrite({ enabled: true, scope: 'both', message: 'x'.repeat(MAX_MESSAGE_LENGTH) }, now).ok, true);
	assert.equal(validateWrite({ enabled: true, scope: 'both', message: 'x'.repeat(MAX_MESSAGE_LENGTH + 1) }, now).ok, false);
});

test('the public API shape is exactly the documented seven fields', () => {
	const state = { enabled: true, scope: 'local', startsAt: 5, message: '', updatedAt: 9, updatedBy: 'admin' };
	const value = publicState(state, 10);
	assert.deepEqual(Object.keys(value).sort(), ['active', 'enabled', 'message', 'remainingMs', 'scope', 'startsAt', 'updatedAt']);
	assert.equal(value.active, true);
	assert.equal(value.message, MAINTENANCE_MESSAGE);
	assert.equal(value.updatedAt, 9);
});

test('the routes keep the documented auth, origin and cache guards', () => {
	const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
	const getRoute = /app\.get\('\/api\/maintenance',[\s\S]*?\n\}\);/.exec(source)?.[0] || '';
	assert.match(getRoute, /set\('Cache-Control', 'no-store'\)/);
	assert.match(getRoute, /publicStateForCaller\(maintenance\.read\(\), requestKind\(req\), Date\.now\(\)\)/);
	const postRoute = /app\.post\('\/api\/maintenance',[\s\S]*?\n\}\);/.exec(source)?.[0] || '';
	assert.match(postRoute, /if \(!auth\.isOwnerAdmin\(req\)\) return res\.status\(403\)/);
	assert.match(postRoute, /req\.is\('application\/json'\)/);
	assert.match(postRoute, /req\.get\('origin'\) !== req\.jserverOrigin/);
	assert.match(postRoute, /validateWrite\(req\.body \|\| \{\}, Date\.now\(\)\)/);
	assert.match(postRoute, /if \(publicView\.active\) stopSessionsForScope\(state\.scope\)/);
});

test('the CLI writes and reads the state without the server running', t => {
	const directory = fixture(t);
	const script = fileURLToPath(new URL('../scripts/maintenance.mjs', import.meta.url));
	const run = (...args) => spawnSync(process.execPath, [script, ...args], {
		env: { ...process.env, AUTH_DIR: directory },
		encoding: 'utf8'
	});

	assert.equal(run('on').status, 2, 'on requires a scope');
	const on = run('on', '--scope', 'remote');
	assert.equal(on.status, 0, on.stderr);
	assert.equal(JSON.parse(on.stdout).scope, 'remote');
	assert.equal(JSON.parse(on.stdout).active, true, 'the CLI always acts immediately');
	const file = JSON.parse(readFileSync(path.join(directory, 'maintenance.json'), 'utf8'));
	assert.equal(file.enabled, true);
	assert.equal(file.scope, 'remote');
	assert.equal(file.startsAt, 0);
	assert.equal(file.updatedBy, 'cli');

	const status = run('status');
	assert.equal(JSON.parse(status.stdout).enabled, true);
	const off = run('off');
	assert.equal(JSON.parse(off.stdout).enabled, false);
	assert.equal(JSON.parse(off.stdout).scope, 'remote', 'off keeps the last scope');
	assert.equal(JSON.parse(off.stdout).active, false);
});
