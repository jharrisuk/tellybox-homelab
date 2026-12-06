import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EXIT_CODES,
	countActiveJellyfinSessions,
	countEncoders,
	countPids,
	decide,
	exitCodeFor,
	formatDecision,
	jellyfinConnection,
	main,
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

	const decision = decide({ jellyfin: jellyfin.active, tellybox: activity.active, downloads: activity.downloads, encoders: 0 });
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

	const decision = decide({ jellyfin: jellyfin.active, tellybox: 0, downloads: 0, encoders: 0 });
	assert.deepEqual(decision, { status: 'busy', jellyfin: 2, tellybox: 0, downloads: 0, encoders: 0 });
	assert.equal(exitCodeFor(decision), 1);
	assert.equal(formatDecision(decision), 'busy jellyfin=2 tellybox=0 downloads=0 encoders=0');
});

test('an active Tellybox download makes the gate busy', () => {
	const activity = readActivityResponse(response({ stats: { active: 0, downloads: 3 } }));
	assert.deepEqual(activity, { ok: true, active: 0, downloads: 3 });

	const decision = decide({ jellyfin: 0, tellybox: activity.active, downloads: activity.downloads, encoders: 0 });
	assert.deepEqual(decision, { status: 'busy', jellyfin: 0, tellybox: 0, downloads: 3, encoders: 0 });
	assert.equal(exitCodeFor(decision), 1);
	assert.equal(formatDecision(decision), 'busy jellyfin=0 tellybox=0 downloads=3 encoders=0');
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
	const decision = decide({ jellyfin: 0, tellybox: 0, downloads: 0 });
	assert.deepEqual(decision, { status: 'unknown', reason: 'counts' });
	assert.equal(exitCodeFor(decision), EXIT_CODES.unknown);
	assert.equal(formatDecision(decision), 'unknown reason=counts');

	const missingEncoders = decide({ jellyfin: 0, tellybox: 0, downloads: 0, encoders: null });
	assert.deepEqual(missingEncoders, { status: 'unknown', reason: 'counts' });
	assert.equal(exitCodeFor(missingEncoders), EXIT_CODES.unknown);

	const malformedBusy = { status: 'busy', jellyfin: 'one', tellybox: 0, downloads: 0, encoders: 0 };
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

// A leaked live encoder is invisible to both session counters: it keeps
// producing segments after the session went idle. The process count is the
// only signal, and it must keep the gate busy.
test('a live encoder keeps the gate busy even with no sessions', () => {
	const decision = decide({ jellyfin: 0, tellybox: 0, downloads: 0, encoders: 1 });
	assert.deepEqual(decision, { status: 'busy', jellyfin: 0, tellybox: 0, downloads: 0, encoders: 1 });
	assert.equal(exitCodeFor(decision), 1);
	assert.equal(formatDecision(decision), 'busy jellyfin=0 tellybox=0 downloads=0 encoders=1');
});

test('encoder counts come from pgrep pid lines', () => {
	assert.equal(countPids(''), 0);
	assert.equal(countPids('123\n456\n'), 2);
	assert.equal(countPids('123\r\n'), 1);
	assert.equal(countPids('not-a-pid\n'), 0);
	assert.equal(countPids(undefined), null);

	assert.equal(countEncoders({ exec: () => '42\n43\n' }), 2);
	assert.equal(
		countEncoders({ exec: () => { throw Object.assign(new Error('no match'), { status: 1 }); } }),
		0,
		'pgrep exit 1 means no ffmpeg'
	);
	assert.equal(
		countEncoders({ exec: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }),
		null,
		'a failed probe is unknown, never zero'
	);
});

function gateOptions({ encoders = 0, encoderCounter } = {}) {
	let line = '';
	const options = {
		configurationPath: '/config/configuration.json',
		connectionPath: '/config/media/connection.json',
		readFile: path => path.endsWith('connection.json')
			? JSON.stringify({ token: 'abc' })
			: JSON.stringify({ services: { jellyfin: { url: 'http://jellyfin:8096' } } }),
		fetchImpl: async url => ({
			ok: true,
			status: 200,
			text: async () => JSON.stringify(String(url).includes('/Sessions') ? [] : { stats: { active: 0, downloads: 0 } })
		}),
		encoderCounter: encoderCounter || (() => encoders),
		stdout: { write: chunk => { line += chunk; } }
	};
	return { options, line: () => line };
}

test('main reports a non-zero encoder count as busy and exits 1', async () => {
	const { options, line } = gateOptions({ encoders: 2 });
	const code = await main(options);
	assert.equal(code, 1);
	assert.equal(line(), 'busy jellyfin=0 tellybox=0 downloads=0 encoders=2\n');
});

test('main is idle only when the encoder count is zero', async () => {
	const { options, line } = gateOptions({ encoders: 0 });
	const code = await main(options);
	assert.equal(code, 0);
	assert.equal(line(), 'idle jellyfin=0 tellybox=0 downloads=0\n');
});

// The deploy script compares the success line with `=`. This test pins that
// exact legacy string, and pins that an encoder leak is busy/exit 1 instead.
test('the success line stays byte-identical and an encoder leak exits busy', async () => {
	const clean = gateOptions({ encoders: 0 });
	assert.equal(await main(clean.options), 0);
	assert.equal(clean.line(), 'idle jellyfin=0 tellybox=0 downloads=0\n');
	assert.equal(clean.line().trim(), 'idle jellyfin=0 tellybox=0 downloads=0');

	const leaked = gateOptions({ encoders: 2 });
	assert.equal(await main(leaked.options), EXIT_CODES.busy);
	assert.equal(leaked.line(), 'busy jellyfin=0 tellybox=0 downloads=0 encoders=2\n');
});

test('main treats a failed encoder probe as unknown, never idle', async () => {
	const { options, line } = gateOptions({ encoderCounter: () => null });
	const code = await main(options);
	assert.equal(code, EXIT_CODES.unknown);
	assert.equal(line(), 'unknown reason=encoders\n');
});
