import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EXIT_CODES,
	countActiveJellyfinSessions,
	decide,
	exitCodeFor,
	formatDecision,
	jellyfinConnection,
	parseActivitySummary,
	parseJson,
	readActivityResponse,
	readJellyfinResponse
} from '../deploy-gate.mjs';

function response(body, { ok = true, status = 200 } = {}) {
	return { ok, status, text: typeof body === 'string' ? body : JSON.stringify(body) };
}

test('valid idle responses decide idle with exit code 0', () => {
	const jellyfin = readJellyfinResponse(response([{ Id: 'session-1', NowPlayingItem: null }]));
	assert.deepEqual(jellyfin, { ok: true, active: 0 });

	const activity = readActivityResponse(response({ stats: { active: 0, downloads: 0 } }));
	assert.deepEqual(activity, { ok: true, active: 0, downloads: 0 });

	const decision = decide({ jellyfin: jellyfin.active, tellybox: activity.active, downloads: activity.downloads });
	assert.deepEqual(decision, { status: 'idle' });
	assert.equal(exitCodeFor(decision), 0);
	assert.equal(formatDecision(decision), 'idle jellyfin=0 tellybox=0 downloads=0');
});

test('an active Jellyfin session makes the gate busy', () => {
	const jellyfin = readJellyfinResponse(response([
		{ Id: 'idle', NowPlayingItem: null },
		{ Id: 'playing', NowPlayingItem: { Id: 'movie-1', Name: 'A film' } },
		{ Id: 'playing-2', NowPlayingItem: { Id: 'episode-1' } }
	]));
	assert.deepEqual(jellyfin, { ok: true, active: 2 });

	const decision = decide({ jellyfin: jellyfin.active, tellybox: 0, downloads: 0 });
	assert.deepEqual(decision, { status: 'busy', jellyfin: 2, tellybox: 0, downloads: 0 });
	assert.equal(exitCodeFor(decision), 1);
	assert.equal(formatDecision(decision), 'busy jellyfin=2 tellybox=0 downloads=0');
});

test('an active Tellybox download makes the gate busy', () => {
	const activity = readActivityResponse(response({ stats: { active: 0, downloads: 3 } }));
	assert.deepEqual(activity, { ok: true, active: 0, downloads: 3 });

	const decision = decide({ jellyfin: 0, tellybox: activity.active, downloads: activity.downloads });
	assert.deepEqual(decision, { status: 'busy', jellyfin: 0, tellybox: 0, downloads: 3 });
	assert.equal(exitCodeFor(decision), 1);
	assert.equal(formatDecision(decision), 'busy jellyfin=0 tellybox=0 downloads=3');
});

test('missing or non-object stats are unknown, never idle', () => {
	for (const body of [
		{},
		null,
		[],
		{ stats: null },
		{ stats: [] },
		{ stats: 'idle' },
		{ stats: { active: 0 } },
		{ stats: { downloads: 0 } }
	]) {
		const result = readActivityResponse(response(body));
		assert.deepEqual(result, { ok: false, reason: 'tellybox_stats' }, `body ${JSON.stringify(body)}`);
	}
});

test('stats must be integer, finite and non-negative', () => {
	assert.deepEqual(parseActivitySummary({ stats: { active: 0, downloads: 0 } }), { active: 0, downloads: 0 });
	for (const value of [1.5, '1', -1, -0.5, NaN, Infinity, -Infinity, null, undefined, true]) {
		assert.equal(parseActivitySummary({ stats: { active: value, downloads: 0 } }), null, `active ${String(value)}`);
		assert.equal(parseActivitySummary({ stats: { active: 0, downloads: value } }), null, `downloads ${String(value)}`);
	}
	assert.deepEqual(
		readActivityResponse(response({ stats: { active: 0, downloads: -2 } })),
		{ ok: false, reason: 'tellybox_stats' }
	);
	assert.deepEqual(
		readActivityResponse(response({ stats: { active: 0.5, downloads: 0 } })),
		{ ok: false, reason: 'tellybox_stats' }
	);
});

test('malformed Jellyfin session entries are unknown', () => {
	assert.equal(countActiveJellyfinSessions([{ NowPlayingItem: null }]), 0);
	assert.equal(countActiveJellyfinSessions([{ NowPlayingItem: { Id: '1' } }, {}]), 1);
	for (const body of [
		{ Sessions: [] },
		null,
		[null],
		[[]],
		['session'],
		[42],
		[{ NowPlayingItem: { Id: '1' } }, null]
	]) {
		assert.deepEqual(readJellyfinResponse(response(body)), { ok: false, reason: 'jellyfin_shape' }, `body ${JSON.stringify(body)}`);
	}
	assert.equal(countActiveJellyfinSessions('[]'), null);
});

test('HTTP failures and missing responses are unknown', () => {
	assert.deepEqual(
		readJellyfinResponse({ ok: false, status: 503, text: '[]' }),
		{ ok: false, reason: 'jellyfin_http_503' }
	);
	assert.deepEqual(
		readJellyfinResponse({ ok: false, status: 0, text: '' }),
		{ ok: false, reason: 'jellyfin_http' }
	);
	assert.deepEqual(readJellyfinResponse(null), { ok: false, reason: 'jellyfin_http' });
	assert.deepEqual(
		readActivityResponse({ ok: false, status: 502, text: '{"stats":{"active":0,"downloads":0}}' }),
		{ ok: false, reason: 'tellybox_http_502' }
	);
	assert.deepEqual(readActivityResponse(undefined), { ok: false, reason: 'tellybox_http' });
});

test('JSON parse failures are unknown', () => {
	assert.deepEqual(parseJson('{"ok":true}'), { ok: true, value: { ok: true } });
	assert.deepEqual(parseJson('{not json'), { ok: false });
	assert.deepEqual(parseJson(''), { ok: false });
	assert.deepEqual(parseJson(undefined), { ok: false });

	assert.deepEqual(
		readJellyfinResponse({ ok: true, status: 200, text: '[' }),
		{ ok: false, reason: 'jellyfin_json' }
	);
	assert.deepEqual(
		readActivityResponse({ ok: true, status: 200, text: '{"stats":' }),
		{ ok: false, reason: 'tellybox_json' }
	);
	assert.deepEqual(
		readActivityResponse({ ok: true, status: 200, text: '' }),
		{ ok: false, reason: 'tellybox_json' }
	);
});

test('Jellyfin configuration requires a base URL and token', () => {
	assert.deepEqual(
		jellyfinConnection({ services: { jellyfin: { url: 'http://jellyfin:8096/' } } }, { token: 'abc' }),
		{ baseUrl: 'http://jellyfin:8096', token: 'abc' }
	);
	assert.equal(jellyfinConnection({ services: { jellyfin: { url: 'http://jellyfin:8096' } } }, {}), null);
	assert.equal(jellyfinConnection({}, { token: 'abc' }), null);
	assert.equal(jellyfinConnection({ services: { jellyfin: { url: '   ' } } }, { token: 'abc' }), null);
	assert.equal(jellyfinConnection({ services: { jellyfin: { url: 42 } } }, { token: 'abc' }), null);
	assert.equal(jellyfinConnection({ services: { jellyfin: { url: 'http://x' } } }, { token: '   ' }), null);
});

test('a malformed count is unknown rather than idle', () => {
	const decision = decide({ jellyfin: 0, tellybox: 0 });
	assert.deepEqual(decision, { status: 'unknown', reason: 'counts' });
	assert.equal(exitCodeFor(decision), EXIT_CODES.unknown);
	assert.equal(formatDecision(decision), 'unknown reason=counts');

	const malformedBusy = { status: 'busy', jellyfin: 'one', tellybox: 0, downloads: 0 };
	assert.equal(exitCodeFor(malformedBusy), EXIT_CODES.unknown);
	assert.equal(formatDecision(malformedBusy), 'unknown reason=counts');
});

test('unknown reasons are sanitized into one compact token', () => {
	const line = formatDecision({ status: 'unknown', reason: 'bad\nTOKEN=secret' });
	assert.equal(line, 'unknown reason=bad_token_secret');
	assert.equal(line.includes('\n'), false);
	assert.equal(formatDecision({ status: 'unknown' }), 'unknown reason=gate_error');
	assert.equal(exitCodeFor({ status: 'nonsense' }), 2);
});
