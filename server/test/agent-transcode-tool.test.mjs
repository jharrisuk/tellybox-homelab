import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentTools } from '../agent-tools.mjs';
import { VIEWER_RULES } from '../agent-gateway.mjs';

const STREAMS = [
	{ Type: 'Video', Codec: 'hevc', Index: 0, Height: 1080 },
	{ Type: 'Audio', Codec: 'eac3', Index: 1, ChannelLayout: '5.1' }
];

function session(overrides = {}) {
	return {
		Id: 'session-secret-id',
		UserName: 'Alice',
		DeviceName: 'Bedroom TV',
		Client: 'Android TV',
		IsLocal: false,
		NowPlayingItem: { Name: 'Film', Type: 'Movie', MediaSources: [{ Bitrate: 8_000_000 }], MediaStreams: STREAMS },
		PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: 10 * 10_000_000, PlayMethod: 'DirectPlay' },
		...overrides
	};
}

function fixture(t, { sessions = [], activity = null } = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-transcode-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const tools = createAgentTools({
		version: '0.26.117',
		authDirectory: directory,
		jelly: async route => route === '/Sessions' ? sessions : {},
		activity: activity || { snapshot: () => ({ active: [], recent: [] }) },
		mediaRoot: '/definitely-not-a-real-root',
		uploadLimit: { status: () => ({ mbps: 50 }) },
		relayStatus: async () => ({ connected: true })
	});
	return { tools, directory };
}

const ROW_KEYS = ['title', 'who', 'device', 'method', 'transcoding', 'reason', 'video', 'audio', 'sourceMbps', 'streamMbps', 'route'];

test('a DirectPlay stream reports transcoding:false with no reason', async t => {
	const { tools } = fixture(t, { sessions: [session()] });
	const result = await tools.call('transcode_status');
	assert.equal(result.count, 1);
	assert.equal(result.transcoding, 0);
	assert.equal(result.direct, 1);
	assert.deepEqual(Object.keys(result).sort(), ['count', 'direct', 'rows', 'transcoding']);
	const [row] = result.rows;
	assert.deepEqual(Object.keys(row).sort(), [...ROW_KEYS].sort());
	assert.equal(row.method, 'DirectPlay');
	assert.equal(row.transcoding, false);
	assert.equal(row.reason, '');
	assert.equal(row.sourceMbps, 8);
	assert.equal(row.streamMbps, 8);
	const serialized = JSON.stringify(result);
	for (const hidden of ['session-secret-id', '192.168.', '10.0.0.', 'token', 'Id']) {
		assert.equal(serialized.includes(hidden), false, hidden + ' must not appear in transcode_status');
	}
});

test('a Jellyfin transcode joins the reported TranscodeReasons', async t => {
	const transcoding = session({
		UserName: 'Bob',
		DeviceName: 'Kitchen',
		NowPlayingItem: { Name: 'Show', Type: 'Episode', MediaSources: [{ Bitrate: 10_000_000 }], MediaStreams: STREAMS },
		PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: 20 * 10_000_000, PlayMethod: 'Transcode' },
		TranscodingInfo: {
			VideoCodec: 'h264', AudioCodec: 'aac', Bitrate: 3_000_000,
			TranscodeReasons: ['VideoCodecNotSupported', 'AudioCodecNotSupported']
		}
	});
	const { tools } = fixture(t, { sessions: [transcoding] });
	const result = await tools.call('transcode_status');
	assert.equal(result.transcoding, 1);
	assert.equal(result.direct, 0);
	assert.equal(result.rows[0].transcoding, true);
	assert.equal(result.rows[0].method, 'Transcode');
	assert.equal(result.rows[0].reason, 'VideoCodecNotSupported, AudioCodecNotSupported');
	assert.equal(result.rows[0].sourceMbps, 10);
	assert.equal(result.rows[0].streamMbps, 3);
});

test('an activity-only transcode carries conversionReason and codecs', async t => {
	const activity = { snapshot: () => ({ active: [{
		deviceName: 'Lounge TV', personName: 'Carol', title: 'Live Match', state: 'playing', position: 120,
		mediaRoute: 'relay', method: 'Transcode', conversionReason: 'Provider source converted for this device',
		videoCodec: 'hevc', audioCodec: 'eac3', qualityMbps: 3.5, sourceMbps: 8
	}], recent: [] }) };
	const { tools } = fixture(t, { sessions: [], activity });
	const watching = await tools.call('watching_now');
	assert.equal(watching.rows[0].conversionReason, 'Provider source converted for this device');
	assert.equal(watching.rows[0].videoCodec, 'hevc');
	assert.equal(watching.rows[0].audioCodec, 'eac3');
	assert.equal(watching.rows[0].qualityMbps, 3.5);
	assert.equal(watching.rows[0].sourceMbps, 8);
	assert.equal(watching.rows[0].transcoding, true);
	assert.equal(watching.rows[0].transcodeReason, 'Provider source converted for this device');
	const result = await tools.call('transcode_status');
	assert.equal(result.rows[0].reason, 'Provider source converted for this device');
	assert.equal(result.rows[0].method, 'Transcode');
	assert.equal(result.rows[0].video, 'hevc');
	assert.equal(result.rows[0].audio, 'eac3');
	assert.equal(result.rows[0].sourceMbps, 8);
	assert.equal(result.rows[0].streamMbps, 3.5);
	assert.equal(result.rows[0].route, 'relay');
});

test('a lower stream bitrate is reported as the quality ceiling', async t => {
	const transcoding = session({
		NowPlayingItem: { Name: 'Film', Type: 'Movie', MediaSources: [{ Bitrate: 10_000_000 }], MediaStreams: STREAMS },
		PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: 0, PlayMethod: 'Transcode' },
		TranscodingInfo: { Bitrate: 3_000_000 }
	});
	const { tools } = fixture(t, { sessions: [transcoding] });
	const result = await tools.call('transcode_status');
	assert.equal(result.rows[0].transcoding, true);
	assert.equal(result.rows[0].reason, 'quality ceiling');
});

test('a transcode with no evidence says not reported rather than guessing', async t => {
	const transcoding = session({
		NowPlayingItem: { Name: 'Film', Type: 'Movie', MediaSources: [{ Bitrate: 8_000_000 }], MediaStreams: STREAMS },
		PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: 0, PlayMethod: 'Transcode' },
		TranscodingInfo: { Bitrate: 8_000_000 }
	});
	const { tools } = fixture(t, { sessions: [transcoding] });
	const result = await tools.call('transcode_status');
	assert.equal(result.rows[0].transcoding, true);
	assert.equal(result.rows[0].reason, 'not reported');
});

test('watching_now counts transcoding and direct streams and states it in the summary', async t => {
	const transcoding = session({
		Id: 'second', UserName: 'Bob', DeviceName: 'Kitchen',
		NowPlayingItem: { Name: 'Show', MediaSources: [{ Bitrate: 10_000_000 }], MediaStreams: STREAMS },
		PlayState: { IsPaused: false, IsPlaying: true, PositionTicks: 0, PlayMethod: 'Transcode' },
		TranscodingInfo: { VideoCodec: 'h264', AudioCodec: 'aac', Bitrate: 3_000_000, TranscodeReasons: ['VideoCodecNotSupported'] }
	});
	const { tools } = fixture(t, { sessions: [session(), transcoding] });
	const result = await tools.call('watching_now');
	assert.equal(result.count, 2);
	assert.equal(result.transcoding, 1);
	assert.equal(result.direct, 1);
	assert.equal(result.summary, '2 active streams, 1 transcoding.');
	assert.deepEqual(result.rows.map(row => row.who), ['Alice', 'Bob'], 'rows keep their order');
});

test('transcode_status reports an honest empty state', async t => {
	const { tools } = fixture(t, { sessions: [] });
	assert.deepEqual(await tools.call('transcode_status'), {
		count: 0, transcoding: 0, direct: 0, rows: [], summary: 'Nothing is playing right now.'
	});
});

test('the family role can use transcode_status', async t => {
	const allow = VIEWER_RULES.findIndex(rule => rule.action === 'tellybox_*' && rule.effect === 'allow');
	assert.ok(allow >= 0, 'family keeps the typed read tools');
	assert.equal(VIEWER_RULES.some(rule => rule.action === 'tellybox_transcode_status' && rule.effect === 'deny'), false);
	const config = JSON.parse(readFileSync(new URL('../../deploy/agent/opencode.json', import.meta.url), 'utf8'));
	const family = config.agents.family.permissions;
	assert.ok(family.some(rule => rule.action === 'tellybox_*' && rule.effect === 'allow'));
	assert.equal(family.some(rule => rule.action === 'tellybox_transcode_status' && rule.effect === 'deny'), false);
	const { tools } = fixture(t);
	assert.ok(tools.names.includes('transcode_status'));
});
