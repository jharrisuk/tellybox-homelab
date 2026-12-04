import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import express from 'express';
import {deviceProfile, playbackVideoCap, TRANSCODE_AUDIO_BUDGET} from '../playback-profile.mjs';

/* The Departed (2006) REMUX: 29.02 Mbps H.264 + DTS-HD MA. The TV has no DTS,
 * so Jellyfin only had to convert audio and emitted `-codec:v:0 copy` at the
 * full 29 Mbps even though the app asked for a 20 Mbps ceiling. The decision
 * under test: copy while the source video fits the ceiling, transcode at the
 * ceiling once it does not. */

const DEPARTED_VIDEO = 29021989;
const DEPARTED_TOTAL = 31958976;
const QUALITY_20 = 20000000;
const CAP_20 = QUALITY_20 - TRANSCODE_AUDIO_BUDGET;

test('video cap applies only above the requested quality', () => {
	assert.equal(playbackVideoCap(0, QUALITY_20), 0, 'unknown source bitrate is not proof of a breach');
	assert.equal(playbackVideoCap(2587067, QUALITY_20), 0, 'below the cap keeps the copy path');
	assert.equal(playbackVideoCap(CAP_20, QUALITY_20), 0, 'exactly at the cap keeps the copy path');
	assert.equal(playbackVideoCap(CAP_20 + 1, QUALITY_20), CAP_20, 'just above the cap re-encodes');
	assert.equal(playbackVideoCap(DEPARTED_VIDEO, QUALITY_20), CAP_20);
	assert.equal(playbackVideoCap(DEPARTED_VIDEO, 8000000), 8000000 - TRANSCODE_AUDIO_BUDGET);
	assert.equal(playbackVideoCap(DEPARTED_VIDEO, 100000), 0, 'a sub-floor ceiling cannot produce a usable cap');
});

test('deviceProfile carries the cap as a VideoBitrate condition without changing copy profile', () => {
	const caps = {
		clientKind: 'android-tv', videoCodecs: ['h264', 'hevc'], audioCodecs: ['aac', 'eac3'],
		containers: ['mkv', 'mp4'], h264Profiles: ['high', 'main'], hevcProfiles: ['main'],
		h264PixelFormats: ['yuv420p'], hevcPixelFormats: ['yuv420p', 'yuv420p10le'], h264MaxLevel: 41, hevcMaxLevel: 153,
		maxAudioChannels: 6, audioChannels: {aac: 2, eac3: 6}, maxWidth: 3840, maxHeight: 2160,
		maxBitrate: 80000000, maxFps: 60, hevcMaxWidth: 3840, hevcMaxHeight: 2160,
		hevcMaxBitrate: 80000000, hevcMaxFps: 60, hevcMain10: true, hls: true, mpegTs: true
	};
	const plain = deviceProfile(false, 200000000, true, [], caps);
	const h264Plain = plain.CodecProfiles.find(profile => profile.Codec === 'h264');
	assert.equal(h264Plain.Conditions.some(condition => condition.Property === 'VideoBitrate'), false,
		'an in-cap source must keep the uncapped direct-play profile');

	const capped = deviceProfile(false, 200000000, true, [], caps, CAP_20);
	const h264 = capped.CodecProfiles.find(profile => profile.Codec === 'h264');
	const condition = h264.Conditions.find(value => value.Property === 'VideoBitrate');
	assert.deepEqual(condition, {Condition: 'LessThanEqual', Property: 'VideoBitrate', Value: String(CAP_20), IsRequired: false});
	const hevc = capped.CodecProfiles.find(profile => profile.Codec === 'hevc');
	assert.ok(hevc.Conditions.find(value => value.Property === 'VideoBitrate' && Number(value.Value) <= CAP_20),
		'HEVC direct play must not exceed the same cap');
	assert.ok(capped.DirectPlayProfiles.some(profile => profile.VideoCodec === 'h264'),
		'the DirectPlay profile itself stays present; the condition rejects an over-cap source');
});

test('local Jellyfin playback transcodes video over the cap and direct-plays at or below it', {timeout: 60000}, async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'jserver-video-cap-'));
	t.after(() => rmSync(directory, {recursive: true, force: true}));
	const id = '0123456789abcdef0123456789abcdef';
	const englishSubtitle = {Type: 'Subtitle', Index: 2, Codec: 'srt', Language: 'eng', IsExternal: true};
	const makeItem = ({videoBitrate, totalBitrate, videoCodec = 'h264', audioCodec = 'aac', audioBitrate = 128000}) => {
		const video = {Type: 'Video', Index: 0, Codec: videoCodec, Profile: 'High', Level: 41, Width: 1920, Height: 1080};
		if (Number(videoBitrate) > 0) video.Bitrate = videoBitrate;
		const source = {Id: 'source', Container: 'mkv', RunTimeTicks: 1510000000, MediaStreams: [
			video,
			{Type: 'Audio', Index: 1, Codec: audioCodec, Language: 'eng', Channels: 2, Bitrate: audioBitrate},
			englishSubtitle
		]};
		const total = totalBitrate === undefined ? (Number(videoBitrate) > 0 ? videoBitrate + audioBitrate : undefined) : totalBitrate;
		if (Number(total) > 0) source.Bitrate = total;
		return {Id: id, Name: 'The Departed', Type: 'Movie', RunTimeTicks: 1510000000, MediaSources: [source]};
	};

	let current = makeItem({videoBitrate: DEPARTED_VIDEO, audioCodec: 'dts', audioBitrate: 2296987});
	const requests = [];
	let exceedOnce = false;
	const upstream = express();
	upstream.use(express.json());
	upstream.get('/Users/test/Items/:id', (req, res) => res.json(current));
	upstream.post('/Items/:id/PlaybackInfo', (req, res) => {
		requests.push({body: req.body, item: current});
		if (exceedOnce) { exceedOnce = false; return res.json({ErrorCode: 'BitrateExceedsLimit'}); }
		const h264 = req.body.DeviceProfile.CodecProfiles.find(profile => profile.Codec === 'h264');
		const condition = h264.Conditions.find(value => value.Property === 'VideoBitrate');
		const source = current.MediaSources[0];
		const video = source.MediaStreams.find(track => track.Type === 'Video');
		// Jellyfin falls back to the source total when the probe omitted the
		// per-stream bitrate; that mirrors the server's own upper bound.
		const effectiveVideoBitrate = Number(video.Bitrate) || Number(source.Bitrate) || 0;
		const capped = Boolean(condition) && effectiveVideoBitrate > Number(condition.Value);
		// Jellyfin's own decision: DTS needs an audio transcode; a video over the
		// profile's VideoBitrate condition adds a video transcode reason too.
		const audioNeedsConversion = source.MediaStreams.some(track => track.Type === 'Audio' && track.Codec === 'dts');
		if (!capped && !audioNeedsConversion) {
			return res.json({PlaySessionId: 'cap-play', MediaSources: [{...source, SupportsDirectPlay: true, SupportsDirectStream: true}]});
		}
		const reasons = [...(audioNeedsConversion ? ['AudioCodecNotSupported'] : []), ...(capped ? ['VideoBitrateNotSupported'] : [])];
		const query = new URLSearchParams({
			VideoBitrate: String(capped ? condition.Value : (Number(source.Bitrate) || 0) - 384000),
			AudioBitrate: '384000', AllowVideoStreamCopy: String(!capped),
			TranscodeReasons: reasons.join(',')
		});
		res.json({PlaySessionId: 'cap-play', MediaSources: [{...source, SupportsDirectPlay: false, SupportsDirectStream: false,
			TranscodingUrl: `/Videos/${id}/master.m3u8?${query}`}]});
	});
	upstream.post('/Sessions/Playing', (req, res) => res.sendStatus(204));
	upstream.post('/Sessions/Playing/Progress', (req, res) => res.sendStatus(204));
	upstream.post('/Sessions/Playing/Stopped', (req, res) => res.sendStatus(204));
	upstream.delete('/Videos/ActiveEncodings', (req, res) => res.sendStatus(204));

	const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
	const jellyfin = await listen(upstream);
	const front = express();
	const local = await listen(front);
	t.after(() => { for (const server of [local, jellyfin]) { server.closeAllConnections(); server.close(); } });
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({userId: 'test', token: 'synthetic-secret'}));
	Object.assign(process.env, {
		NODE_ENV: 'test', PORT: String(local.address().port), JELLYFIN_URL: `http://127.0.0.1:${jellyfin.address().port}`,
		DATA_DIR: directory, AUTH_DIR: directory, LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8'
	});
	(await import('./enabled-fixture.mjs')).enableIntegrations();
	front.use((await import('../server.mjs')).app);
	const base = `http://127.0.0.1:${local.address().port}`;
	const play = async body => {
		const response = await fetch(base + '/api/play', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: base}, body: JSON.stringify(body)});
		const json = await response.json();
		if (json.session) await fetch(base + '/api/sessions/' + json.session, {method: 'POST', headers: {'Content-Type': 'application/json', Origin: base}, body: JSON.stringify({action: 'stop'})});
		return {status: response.status, json};
	};
	const native = {id, quality: QUALITY_20, native: true, client: 'android'};

	// 1. The live defect: 29 Mbps video, only audio needs conversion.
	const over = await play(native);
	assert.equal(over.status, 200, JSON.stringify(over.json));
	const overBody = requests.at(-1).body;
	const overH264 = overBody.DeviceProfile.CodecProfiles.find(profile => profile.Codec === 'h264');
	assert.equal(overH264.Conditions.find(value => value.Property === 'VideoBitrate').Value, String(CAP_20),
		'the PlaybackInfo profile must reject the 29 Mbps video copy');
	assert.ok(overBody.MaxStreamingBitrate >= DEPARTED_TOTAL,
		'the local ceiling stays raised so Jellyfin does not refuse the file');
	assert.equal(over.json.kind, 'hls');
	assert.equal(over.json.method, 'Transcode');
	const overResource = Buffer.from(over.json.url.split('/').at(-1), 'base64url').toString();
	assert.match(overResource, /master\.m3u8/);
	assert.match(overResource, /VideoBitrate=19616000/);
	assert.match(over.json.conversionReason || '', /video bitrate not supported/,
		'the reason must say the video is re-encoded, never "(video copied)"');
	assert.doesNotMatch(over.json.conversionReason || '', /video copied/);

	// 2. At the cap: copy stays available (no VideoBitrate condition).
	current = makeItem({videoBitrate: CAP_20});
	const at = await play(native);
	assert.equal(at.status, 200, JSON.stringify(at.json));
	const atH264 = requests.at(-1).body.DeviceProfile.CodecProfiles.find(profile => profile.Codec === 'h264');
	assert.equal(atH264.Conditions.some(value => value.Property === 'VideoBitrate'), false);
	assert.equal(at.json.kind, 'video');
	assert.equal(at.json.method, 'DirectPlay');

	// 3. Below the cap: DirectPlay is untouched.
	current = makeItem({videoBitrate: 2587067});
	const below = await play(native);
	assert.equal(below.status, 200, JSON.stringify(below.json));
	assert.equal(below.json.kind, 'video');
	assert.equal(below.json.method, 'DirectPlay');

	// 4. A probe that omits the per-stream bitrate falls back to the source
	//    total as the cap upper bound.
	current = makeItem({totalBitrate: DEPARTED_TOTAL});
	const totalOver = await play(native);
	assert.equal(totalOver.status, 200, JSON.stringify(totalOver.json));
	const totalOverH264 = requests.at(-1).body.DeviceProfile.CodecProfiles.find(profile => profile.Codec === 'h264');
	assert.equal(totalOverH264.Conditions.find(value => value.Property === 'VideoBitrate').Value, String(CAP_20),
		'the total is a safe upper bound when the per-stream bitrate is absent');
	assert.equal(totalOver.json.method, 'Transcode');
	assert.match(totalOver.json.conversionReason || '', /video bitrate not supported/);

	// 5. Absent per-stream bitrate but a total inside the cap keeps the copy.
	current = makeItem({totalBitrate: 10000000});
	const totalInside = await play(native);
	assert.equal(totalInside.status, 200, JSON.stringify(totalInside.json));
	const totalInsideH264 = requests.at(-1).body.DeviceProfile.CodecProfiles.find(profile => profile.Codec === 'h264');
	assert.equal(totalInsideH264.Conditions.some(value => value.Property === 'VideoBitrate'), false,
		'a total inside the cap cannot prove a video breach');
	assert.equal(totalInside.json.method, 'DirectPlay');

	// 6. No bitrate evidence at all stays on the existing copy path.
	current = makeItem({});
	const unknown = await play(native);
	assert.equal(unknown.status, 200, JSON.stringify(unknown.json));
	const unknownH264 = requests.at(-1).body.DeviceProfile.CodecProfiles.find(profile => profile.Codec === 'h264');
	assert.equal(unknownH264.Conditions.some(value => value.Property === 'VideoBitrate'), false,
		'an unknown source cannot be capped without evidence');
	assert.equal(unknown.json.method, 'DirectPlay');

	// 7. The BitrateExceedsLimit retry must keep the cap, not uncap the video.
	current = makeItem({videoBitrate: DEPARTED_VIDEO, audioCodec: 'dts', audioBitrate: 2296987});
	exceedOnce = true;
	const retried = await play(native);
	assert.equal(retried.status, 200, JSON.stringify(retried.json));
	const retryBodies = requests.filter(request => request.item === current).map(request => request.body);
	assert.equal(retryBodies.length, 2, 'one bounded retry after BitrateExceedsLimit');
	assert.equal(retryBodies[1].MaxStreamingBitrate, 1000000000);
	const retryH264 = retryBodies[1].DeviceProfile.CodecProfiles.find(profile => profile.Codec === 'h264');
	assert.equal(retryH264.Conditions.find(value => value.Property === 'VideoBitrate').Value, String(CAP_20),
		'the uncapped retry ceiling must not uncap the video bitrate');
	assert.equal(retried.json.method, 'Transcode');
});
