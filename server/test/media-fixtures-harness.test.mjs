// Worked example for test/media-fixtures.mjs — proves the harness end to end
// against the real VOD player, and proves the media the viewer receives
// (decoded timestamps, selected audio seconds, last decodable frame), not just
// playlist text. This file is additive; no existing test is modified.
//
// Run: node --test test/media-fixtures-harness.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createVodPlayer, vodCopySegmentSeconds} from '../vod-player.mjs';
import {
	hasFfmpeg, counterH264, irregularH264, hevcMain10, hevcMain10Supported,
	rangeOpener, copyCapabilities, disposeFixtures, generationReport,
	decodedFrames, frameHashes, lastDecodableFrame, audioIdentity, audioToneSeconds,
	keyframeTimes, parsePlaylist, streamInfo, formatDuration, segmentFile,
} from './media-fixtures.mjs';

test('playlist parser reads durations, target and ENDLIST', () => {
	const plan = parsePlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.000,\nsegment000000000.ts\n#EXTINF:4.000,\nsegment000000001.ts\n#EXTINF:4.000,\nsegment000000002.ts\n#EXT-X-ENDLIST\n');
	assert.equal(plan.targetDuration, 4);
	assert.deepEqual(plan.durations, [4, 4, 4]);
	assert.equal(plan.segments[2].uri, 'segment000000002.ts');
	assert.equal(plan.endlist, true);
});

test('fixtures are byte-deterministic across regenerations', {skip: !hasFfmpeg, timeout: 120000}, async () => {
	const first = await counterH264({seconds: 4});
	const second = await counterH264({seconds: 4});
	assert.equal(second.file, first.file, 'generation is memoized once per run');
	assert.equal(second.sha256, first.sha256);
	// Force a genuinely fresh generation in a new temp root and compare bytes.
	await disposeFixtures();
	const rebuilt = await counterH264({seconds: 4});
	assert.notEqual(rebuilt.file, first.file);
	assert.equal(rebuilt.sha256, first.sha256, 'same recipe must produce identical bytes');
	assert.ok(['drawtext', 'testsrc2'].includes(rebuilt.counter));
	assert.deepEqual(rebuilt.keyframes, [0], 'a 4 s title has exactly one keyframe at 0');
});

test('a 12 s constant-GOP copy produces 3 segments and the last decodes to the advertised end', {skip: !hasFfmpeg, timeout: 180000}, async t => {
	t.after(disposeFixtures);
	const source = await counterH264({seconds: 12, gopSeconds: 4});
	assert.deepEqual(source.keyframes, [0, 4, 8]);
	assert.equal(vodCopySegmentSeconds(source.keyframes), 4, 'the proven grid is 4 s');

	const player = createVodPlayer({open: rangeOpener(await readFile(source.file))});
	const session = await player.start({type: 'movie', uuid: 'harness-copy-12'}, {capabilities: copyCapabilities(), quality: 20000000});
	try {
		assert.equal(session.method, 'Copy');
		assert.equal(session.videoCodec, 'h264');
		assert.equal(session.audioCodec, 'aac');
		assert.equal(session.producer().segmentSeconds, 4);
		assert.equal(session.producer().total, 3, '12 s on a proven 4 s grid is exactly 3 segments');

		const plan = parsePlaylist((await session.read('index.m3u8')).toString());
		assert.equal(plan.segments.length, 3);
		assert.equal(plan.endlist, true);
		assert.ok(plan.targetDuration >= Math.max(...plan.durations));
		const advertisedEnd = plan.durations.reduce((sum, d) => sum + d, 0);
		assert.ok(Math.abs(advertisedEnd - 12) < 0.2, `advertised end ${advertisedEnd} must be the real 12 s`);

		// Every advertised segment is real media on the absolute timeline.
		const files = [];
		for (let n = 0; n < 3; n++) {
			const bytes = await session.read('segment' + String(n).padStart(9, '0') + '.ts');
			assert.ok(bytes.length > 1000);
			files.push(await segmentFile(t, bytes, `copy-${n}.ts`));
		}
		const frames = files.map(file => decodedFrames(file));
		assert.ok(Math.min(...frames[0].map(f => f.ptsTime)) < 0.6, 'copy must not inherit the MPEG-TS mux delay');
		for (let n = 0; n < 3; n++) {
			const times = frames[n].map(f => f.ptsTime);
			assert.ok(Math.min(...times) >= 4 * n - 0.6 && Math.min(...times) < 4 * n + 0.6, `segment ${n} must start at its absolute ${4 * n}s, got ${Math.min(...times)}`);
			assert.ok(Math.max(...times) > 4 * n + 3.8, `segment ${n} must carry its full 4 s of frames`);
			assert.equal(streamInfo(files[n], 'v:0').codec_name, 'h264');
		}
		for (let n = 1; n < 3; n++) {
			const previousEnd = Math.max(...frames[n - 1].map(f => f.ptsTime));
			const nextStart = Math.min(...frames[n].map(f => f.ptsTime));
			assert.ok(nextStart > previousEnd && nextStart - previousEnd < 0.3, 'adjacent segments must be continuous and non-overlapping');
		}

		// The last segment decodes to the advertised end with the source's own
		// frames: identical decoded pixels, correct audio seconds, real tail.
		const last = files[2];
		assert.ok(Math.abs(formatDuration(last) - plan.durations[2]) <= 0.15, 'EXTINF must match the emitted final segment');
		const lastFrame = lastDecodableFrame(last);
		assert.equal(lastFrame.count, 100, 'the final segment holds the full 100-frame GOP');
		assert.ok(lastFrame.ptsTime >= advertisedEnd - 0.1, `last decodable frame ${lastFrame.ptsTime}s must reach the advertised end ${advertisedEnd}s`);
		assert.deepEqual(frameHashes(last), frameHashes(source.file, {ss: 8}), 'the viewer receives bit-identical source frames');
		assert.equal(lastFrame.md5, frameHashes(source.file).at(-1), 'the last frame is the source\'s last frame');
		const audio = audioIdentity(last);
		assert.equal(audio.codec_name, 'aac');
		assert.equal(Number(audio.channels), 2);
		const tones = audioToneSeconds(last);
		assert.deepEqual(tones.map(w => w.toneSecond), [8, 9, 10, 11], 'the selected audio seconds are exactly 8..11');
		assert.ok(tones.every(w => w.confidence > 0.4), `tone detection must be decisive: ${JSON.stringify(tones)}`);

		await assert.rejects(() => session.read('segment000000003.ts'), error => error.status === 404, 'no phantom fourth segment');
	} finally {
		await session.stop();
	}
});

test('an irregular GOP fails the copy grid closed and transcodes', {skip: !hasFfmpeg, timeout: 180000}, async t => {
	t.after(disposeFixtures);
	const source = await irregularH264({seconds: 12});
	const times = keyframeTimes(source.file);
	assert.ok(times.length >= 4);
	assert.equal(vodCopySegmentSeconds(times), 0, 'irregular keyframe spacing must not prove a copy grid');

	const player = createVodPlayer({open: rangeOpener(await readFile(source.file))});
	const session = await player.start({type: 'movie', uuid: 'harness-irregular'}, {capabilities: copyCapabilities(), quality: 20000000});
	try {
		assert.equal(session.method, 'Transcode');
		assert.equal(session.producer().copy, false);
		const segment = await segmentFile(t, await session.read('segment000000000.ts'), 'irregular-0.ts');
		assert.equal(streamInfo(segment, 'v:0').codec_name, 'h264');
		assert.ok(decodedFrames(segment).length > 0);
		// The transcode still delivers the right audio seconds, not silence.
		const tones = audioToneSeconds(segment);
		assert.deepEqual(tones.slice(0, 4).map(w => w.toneSecond), [0, 1, 2, 3]);
	} finally {
		await session.stop();
	}
});

test('AC3 source remuxes video unchanged and delivers AAC stereo with the right audio seconds', {skip: !hasFfmpeg, timeout: 180000}, async t => {
	t.after(disposeFixtures);
	const source = await counterH264({seconds: 12, gopSeconds: 4, audioCodec: 'ac3', audioChannels: 6});
	assert.equal(audioIdentity(source.file).codec_name, 'ac3');
	const player = createVodPlayer({open: rangeOpener(await readFile(source.file))});
	const session = await player.start({type: 'movie', uuid: 'harness-remux'}, {capabilities: copyCapabilities(), quality: 20000000});
	try {
		assert.equal(session.method, 'Remux');
		assert.equal(session.producer().total, 3);
		const last = await segmentFile(t, await session.read('segment000000002.ts'), 'remux-last.ts');
		assert.equal(streamInfo(last, 'v:0').codec_name, 'h264');
		const audio = audioIdentity(last);
		assert.equal(audio.codec_name, 'aac');
		assert.equal(Number(audio.channels), 2);
		assert.deepEqual(frameHashes(last), frameHashes(source.file, {ss: 8}), 'remux must not touch the video pixels');
		assert.deepEqual(audioToneSeconds(last).map(w => w.toneSecond), [8, 9, 10, 11], 'converted audio keeps the source seconds');
	} finally {
		await session.stop();
	}
});

test('HEVC Main 10 fixture is real 10-bit media, or explicitly skipped', {skip: !hasFfmpeg, timeout: 120000}, async t => {
	if (!(await hevcMain10Supported())) return t.skip('local ffmpeg cannot encode HEVC Main 10');
	t.after(disposeFixtures);
	const source = await hevcMain10({seconds: 8});
	const video = streamInfo(source.file, 'v:0');
	assert.equal(video.codec_name, 'hevc');
	assert.match(String(video.profile), /Main 10/i);
	assert.equal(video.pix_fmt, 'yuv420p10le');
	const last = lastDecodableFrame(source.file);
	assert.equal(last.count, 200);
	assert.ok(last.ptsTime > 7.9, `8 s at 25 fps must decode to ~7.96 s, got ${last.ptsTime}`);
	assert.deepEqual(audioToneSeconds(source.file).map(w => w.toneSecond), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('generation budget is reported (target: under 5 s total)', {skip: !hasFfmpeg, timeout: 120000}, async () => {
	await counterH264({seconds: 12});
	await irregularH264({seconds: 12});
	const report = generationReport();
	const total = Object.values(report).reduce((sum, ms) => sum + ms, 0);
	console.log(`media-fixtures generation: ${total} ms`, report);
	assert.ok(total < 30000, `generation must stay bounded on slow machines, took ${total} ms`);
});
