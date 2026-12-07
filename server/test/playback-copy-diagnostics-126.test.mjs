import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { metadata } from '../../relay/worker/players.mjs';
import { createVodPlayer, vodCopyEligible, vodSourceDiagnostics } from '../vod-player.mjs';
import { normalizeRelayQuality, relayQualityDefault, relayQualityLabel } from '../relay-media/quality.mjs';
import { createActivity } from '../activity.mjs';
import { capabilities, fileOpener, h264Aac, hasFfmpeg } from './consolidation-123-vod-fixture.mjs';

const hevcCaps = (overrides = {}) => ({ videoCodecs: ['hevc'], audioCodecs: ['aac'], maxWidth: 1920, maxHeight: 1080, maxBitrate: 8000000, maxFps: 30,
	hevcMaxWidth: 3840, hevcMaxHeight: 2160, hevcMaxBitrate: 80000000, hevcMaxFps: 60, hevcMaxLevel: 120,
	hevcProfiles: ['main'], hevcPixelFormats: ['yuv420p'], hevcMain10: false, hevcEvidence: true, hls: true, mpegTs: true, ...overrides });

const hevcInfo = ({ bitrate = '6000000', audio = 'aac', subtitle = 'subrip' } = {}) => ({
	format: { duration: '600.000000', bit_rate: bitrate, format_name: 'matroska,webm' },
	streams: [
		{ index: 0, codec_type: 'video', codec_name: 'hevc', profile: 'Main', level: 120, pix_fmt: 'yuv420p', width: 1920, height: 1080, r_frame_rate: '25/1', bit_rate: bitrate },
		{ index: 1, codec_type: 'audio', codec_name: audio, channels: 2, tags: { language: 'eng' } },
		{ index: 2, codec_type: 'subtitle', codec_name: subtitle, tags: { language: 'eng' } }
	]
});

const plan = { segmentSeconds: 2, firstKeyframe: 0 };

test('Original copies a source above 20 Mbps when the client can decode it', () => {
	const info = hevcInfo({ bitrate: '30000000' });
	const result = metadata(info, undefined, null, -1, { capabilities: hevcCaps(), quality: 0, copyPlan: plan });
	assert.equal(result.method, 'Copy');
	assert.deepEqual(result.copyBlockers, []);
	assert.equal(result.sourceBitrate, 30000000);
});

test('Original still transcodes above the client maxBitrate', () => {
	const info = hevcInfo({ bitrate: '30000000' });
	const result = metadata(info, undefined, null, -1, { capabilities: hevcCaps({ hevcMaxBitrate: 8000000 }), quality: 0, copyPlan: plan });
	assert.equal(result.method, 'Transcode');
	assert.ok(result.copyBlockers.includes('copy-ineligible:bitrate-decoder'), result.copyBlockers.join(','));
});

test('an explicit 8 Mbps rung still caps and transcodes', () => {
	const info = hevcInfo({ bitrate: '30000000' });
	const result = metadata(info, undefined, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan });
	assert.equal(result.method, 'Transcode');
	assert.ok(result.copyBlockers.includes('copy-ineligible:bitrate-quality'), result.copyBlockers.join(','));
});

test('the streamed VOD default is 20 Mbps and Original is preserved', () => {
	assert.equal(relayQualityDefault('vod'), 20000000);
	assert.equal(relayQualityDefault('live'), 20000000);
	assert.equal(relayQualityDefault('catchup'), 8000000);
	assert.equal(normalizeRelayQuality('vod', undefined), 20000000);
	assert.equal(normalizeRelayQuality('vod', 0), 0);
	assert.equal(normalizeRelayQuality('vod', 2000000), 2000000);
	assert.equal(normalizeRelayQuality('vod', 1234), 20000000);
	assert.equal(normalizeRelayQuality('vod', undefined, 0), 0, 'a prior Original survives a seek');
	assert.equal(normalizeRelayQuality('catchup', 0), 8000000, 'catch-up has no copy path, so Original falls back to 8');
	assert.equal(relayQualityLabel(0), 'Original');
	assert.equal(relayQualityLabel(8000000), '8 Mbps');
});

test('copy eligibility agrees with the Original rung', () => {
	const video = { codec_name: 'hevc', profile: 'Main', level: 120, pix_fmt: 'yuv420p', width: 1920, height: 1080, r_frame_rate: '25/1', bit_rate: 30000000 };
	const format = { format_name: 'matroska', bit_rate: 30000000 };
	const audio = { codec_name: 'aac', channels: 2 };
	assert.equal(vodCopyEligible(video, format, { capabilities: hevcCaps(), quality: 0, audio, container: 'matroska' }), true);
	const blockers = [];
	assert.equal(vodCopyEligible(video, format, { capabilities: hevcCaps({ hevcMaxBitrate: 8000000 }), quality: 0, audio, container: 'matroska', blockers }), false);
	assert.ok(blockers.includes('bitrate-decoder'));
});

test('a Transcode records the source bitrate and every blocker in decision order', () => {
	const info = hevcInfo({ bitrate: '30000000' });
	const result = metadata(info, 2, null, -1, { capabilities: hevcCaps({ hevcMaxBitrate: 8000000 }), quality: 8000000, copyPlan: null, textSubtitles: false });
	assert.equal(result.method, 'Transcode');
	assert.deepEqual(result.copyBlockers, [
		'copy-plan',
		'subtitle-burn:text',
		'copy-ineligible:bitrate-quality'
	]);
	assert.equal(result.sourceBitrate, 30000000);
	assert.equal(result.sourceCodec, 'hevc');
	assert.equal(result.sourceProfile, 'Main');
	assert.equal(result.sourceLevel, 120);
	assert.equal(result.sourcePixFmt, 'yuv420p');
	assert.equal(result.sourceWidth, 1920);
	assert.equal(result.sourceHeight, 1080);
	assert.equal(result.sourceFps, 25);
	assert.equal(result.sourceAudioCodec, 'aac');
	assert.equal(result.sourceAudioChannels, 2);
});

test('Remux and Copy also carry the source numbers', () => {
	const remux = metadata(hevcInfo({ audio: 'ac3' }), undefined, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan });
	assert.equal(remux.method, 'Remux');
	assert.deepEqual(remux.copyBlockers, []);
	assert.equal(remux.sourceBitrate, 6000000);
	assert.equal(remux.sourceCodec, 'hevc');
	assert.equal(remux.sourceAudioCodec, 'ac3');
	const copy = metadata(hevcInfo(), undefined, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan });
	assert.equal(copy.method, 'Copy');
	assert.deepEqual(copy.copyBlockers, []);
	assert.equal(copy.sourceBitrate, 6000000);
});

test('source diagnostics omit absent values but keep bitrate 0 as unknown', () => {
	const empty = vodSourceDiagnostics({});
	assert.deepEqual(empty, { sourceBitrate: 0 });
	const partial = vodSourceDiagnostics({ streams: [{ codec_type: 'video', codec_name: 'hevc', level: 0, width: 0 }] });
	assert.equal(partial.sourceBitrate, 0);
	assert.equal(partial.sourceCodec, 'hevc');
	assert.equal(Object.hasOwn(partial, 'sourceLevel'), false);
	assert.equal(Object.hasOwn(partial, 'sourceWidth'), false);
	assert.equal(Object.hasOwn(partial, 'sourceFps'), false);
	const hostile = vodSourceDiagnostics({ streams: [{ codec_type: 'video', codec_name: 'https://provider.invalid/x?token=secret', profile: 'Main', width: 1920 }] });
	assert.equal(Object.hasOwn(hostile, 'sourceCodec'), false, 'URL-shaped codec text is refused');
	assert.equal(hostile.sourceProfile, 'Main');
});

test('the diagnostics payload never contains a URL or token', () => {
	const info = hevcInfo();
	info.format.format_name = 'matroska';
	const result = metadata(info, undefined, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan });
	const text = JSON.stringify(result);
	assert.ok(!/https?:\/\//i.test(text));
	assert.ok(!/token|signature|password|authorization/i.test(text));
});

test('People & activity keeps copyBlockers and the source numbers', () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'copy-diag-'));
	const activity = createActivity(directory);
	try {
		activity.begin('session-1', { personName: 'James' }, { Id: 'dispatch-episode-1', Name: 'Pilot', SeriesName: 'Show' });
		const source = { copyBlockers: ['copy-plan', 'copy-ineligible:bitrate-quality'], sourceBitrate: 30000000, sourceCodec: 'hevc',
			sourceProfile: 'Main', sourceLevel: 120, sourcePixFmt: 'yuv420p', sourceWidth: 1920, sourceHeight: 1080, sourceFps: 25,
			sourceAudioCodec: 'aac', sourceAudioChannels: 2 };
		activity.update('session-1', { state: 'playing', method: 'Transcode', ...source });
		const active = activity.snapshot().active.find(entry => entry.itemId === 'dispatch-episode-1');
		assert.ok(active);
		assert.deepEqual(active.copyBlockers, ['copy-plan', 'copy-ineligible:bitrate-quality']);
		assert.equal(active.sourceBitrate, 30000000);
		assert.equal(active.sourceCodec, 'hevc');
		assert.equal(active.sourceWidth, 1920);
		assert.equal(active.sourceFps, 25);
		assert.equal(active.sourceAudioChannels, 2);
		assert.ok(!JSON.stringify(active).includes('http'));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test('an auto-selected image subtitle is skipped; an explicit one still burns', () => {
	const image = hevcInfo({ subtitle: 'hdmv_pgs_subtitle' });
	const autoImage = metadata(image, undefined, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, preferEnglishSubtitles: true, textSubtitles: true });
	assert.equal(autoImage.method, 'Copy', 'the copy is preserved');
	assert.deepEqual(autoImage.copyBlockers, ['subtitle-skipped:auto-image']);
	assert.equal(autoImage.subtitleIndex, -1);
	const explicitImage = metadata(image, 2, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan });
	assert.equal(explicitImage.method, 'Transcode');
	assert.deepEqual(explicitImage.copyBlockers, ['subtitle-burn:image']);
});

test('auto text keeps sidecars and no subtitle selection stays a copy', () => {
	const autoText = metadata(hevcInfo(), undefined, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, preferEnglishSubtitles: true, textSubtitles: true });
	assert.equal(autoText.method, 'Copy');
	assert.deepEqual(autoText.copyBlockers, []);
	const none = metadata(hevcInfo(), undefined, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan });
	assert.equal(none.method, 'Copy');
	assert.deepEqual(none.copyBlockers, []);
});

test('an external text subtitle is a sidecar, not a burn, when text sidecars are on', () => {
	const info = hevcInfo();
	// No embedded English: the server would look this up as an external SRT.
	info.streams[2].tags.language = 'fre';
	const sidecar = metadata(info, 1000001, true, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, textSubtitles: true });
	assert.equal(sidecar.method, 'Copy', 'a WebVTT sidecar must not force a transcode');
	assert.deepEqual(sidecar.copyBlockers, ['subtitle-sidecar:external']);
	assert.equal(sidecar.subtitleIndex, 1000001);
	const track = sidecar.subtitles.find(entry => entry.index === 1000001);
	assert.ok(track?.hls, 'the external track is advertised as an HLS caption rendition');
	assert.equal(track.nativeTitle, 'tellybox-subtitle-1000001');
	const remux = metadata(hevcInfo({ audio: 'ac3' }), 1000001, true, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, textSubtitles: true });
	assert.equal(remux.method, 'Remux', 'sidecar captions still allow a remux');
	assert.deepEqual(remux.copyBlockers, ['subtitle-sidecar:external']);
});

test('the same external subtitle burns when the client cannot do text sidecars', () => {
	const info = hevcInfo();
	info.streams[2].tags.language = 'fre';
	const burned = metadata(info, 1000001, true, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, textSubtitles: false });
	assert.equal(burned.method, 'Transcode');
	assert.deepEqual(burned.copyBlockers, ['subtitle-burn:external']);
});

test('every text subtitle codec is a sidecar; only image subtitles and legacy clients burn', () => {
	const textCodecs = ['subrip', 'srt', 'mov_text', 'webvtt', 'ass', 'ssa', 'ttml', 'text'];
	for (const codec of textCodecs) {
		const result = metadata(hevcInfo({ subtitle: codec }), 2, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, textSubtitles: true });
		assert.notEqual(result.method, 'Transcode', `${codec} must stay Copy/Remux`);
		assert.ok(!result.copyBlockers.some(reason => reason.startsWith('subtitle-burn:')), `${codec} must not burn: ${result.copyBlockers.join(',')}`);
	}
	for (const codec of ['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle']) {
		const result = metadata(hevcInfo({ subtitle: codec }), 2, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, textSubtitles: true });
		assert.equal(result.method, 'Transcode', `${codec} is explicitly selected and must burn`);
		assert.ok(result.copyBlockers.includes('subtitle-burn:image'), `${codec} burn reason: ${result.copyBlockers.join(',')}`);
	}
	const legacy = metadata(hevcInfo(), 2, null, -1, { capabilities: hevcCaps(), quality: 8000000, copyPlan: plan, textSubtitles: false });
	assert.equal(legacy.method, 'Transcode', 'a client that cannot render text still gets a burn');
	assert.ok(legacy.copyBlockers.includes('subtitle-burn:text'));
});

test('a malformed external VTT is omitted, never burned or transcoded', { skip: !hasFfmpeg, timeout: 120000 }, async t => {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'copy-sidecar-bad-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const externalFile = path.join(dir, 'external.vtt');
	writeFileSync(externalFile, 'not a webvtt file\n');
	const fixture = await h264Aac({ seconds: 16 });
	const player = createVodPlayer({ open: fileOpener(fixture.file) });
	const external = { file: externalFile, localName: 'external.vtt', index: 1000001, label: 'English · OpenSubtitles', tags: { language: 'en' } };
	const session = await player.start({ type: 'movie', uuid: 'external-sidecar-bad' }, {
		capabilities: capabilities(), quality: 8000000, textSubtitles: true, subtitleIndex: 1000001, externalSubtitle: external
	});
	try {
		assert.equal(session.method, 'Copy', 'a failed subtitle conversion must not transcode');
		assert.ok(session.copyBlockers.includes('subtitle-omitted:convert-failed'), session.copyBlockers.join(','));
		assert.equal(session.subtitleIndex, -1);
		assert.ok(!session.subtitles.some(track => track.index === 1000001), 'the unusable subtitle is omitted');
		assert.ok((await session.read('segment000000000.ts')).length > 100, 'video still plays');
	} finally {
		await session.stop();
	}
});

test('the external sidecar is reachable as valid WebVTT through the caption route', { skip: !hasFfmpeg, timeout: 120000 }, async t => {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'copy-sidecar-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const externalFile = path.join(dir, 'external.vtt');
	writeFileSync(externalFile, 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nEXTERNAL_CUE\n');
	const fixture = await h264Aac({ seconds: 16 });
	const player = createVodPlayer({ open: fileOpener(fixture.file) });
	const external = { file: externalFile, localName: 'external.vtt', index: 1000001, label: 'English · OpenSubtitles', tags: { language: 'en' } };
	const session = await player.start({ type: 'movie', uuid: 'external-sidecar-test' }, {
		capabilities: capabilities(), quality: 8000000, textSubtitles: true, subtitleIndex: 1000001, externalSubtitle: external
	});
	try {
		assert.equal(session.method, 'Copy', 'the external text sidecar must keep the copy');
		assert.deepEqual(session.copyBlockers, ['subtitle-sidecar:external']);
		assert.ok(session.subtitles.some(track => track.index === 1000001 && track.hls === true && track.nativeTitle === 'tellybox-subtitle-1000001'));
		const master = (await session.read('index.m3u8')).toString();
		assert.match(master, /#EXT-X-MEDIA:TYPE=SUBTITLES/);
		assert.match(master, /NAME="tellybox-subtitle-1000001"/);
		assert.match(master, /URI="captions-1000001\.m3u8"/);
		const captionPlaylist = (await session.read('captions-1000001.m3u8')).toString();
		assert.match(captionPlaylist, /^#EXTM3U/m);
		assert.match(captionPlaylist, /caption-1000001-0\.vtt/);
		// Starting the first video segment proves the caption route against a
		// running producer rather than only the static file.
		assert.ok((await session.read('segment000000000.ts')).length > 100);
		const vtt = (await session.read('caption-1000001-0.vtt')).toString();
		assert.match(vtt, /^WEBVTT/);
		assert.match(vtt, /EXTERNAL_CUE/);
	} finally {
		await session.stop();
	}
});
