/*
 * Release 0.26.108: a browser that can really decode HEVC must be able to have
 * HEVC copied instead of transcoded. The server only trusts it when the payload
 * carries explicit evidence, so both web players now send it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sanitizeCapabilities } from '../capabilities.mjs';

const root = path.resolve(import.meta.dirname, '../public');

test('both web players send the explicit HEVC evidence the server requires', () => {
	for (const name of ['app.js', 'share-player.js']) {
		const src = readFileSync(path.join(root, name), 'utf8');
		assert.match(src, /hevcMaxLevel:\s*120/, `${name} must name the level that was probed`);
		assert.match(src, /hevcProfiles:/, `${name} must name the profiles`);
		assert.match(src, /hevcPixelFormats:/, `${name} must name the pixel formats`);
		assert.match(src, /hvc1\.2\.4\.L120\.B0/, `${name} keeps the Main10 probe`);
	}
});

test('the payload a HEVC-capable browser sends is accepted as evidence', () => {
	const caps = sanitizeCapabilities({
		videoCodecs: ['h264', 'hevc'], audioCodecs: ['aac'],
		maxWidth: 1920, maxHeight: 1080, maxBitrate: 20000000, maxFps: 30,
		hevcMaxWidth: 1920, hevcMaxHeight: 1080, hevcMaxBitrate: 20000000, hevcMaxFps: 30,
		hevcMain10: true, hevcMaxLevel: 120,
		hevcProfiles: ['main', 'main10'], hevcPixelFormats: ['yuv420p', 'yuv420p10le'],
		hls: true, mpegTs: true
	});
	assert.equal(caps.hevcEvidence, true, 'a proven browser must be allowed to copy HEVC');
	assert.equal(caps.hevcMaxLevel, 120);
});

test('a browser without HEVC still gets no evidence and stays h264 only', () => {
	const caps = sanitizeCapabilities({
		videoCodecs: ['h264'], audioCodecs: ['aac'],
		maxWidth: 1920, maxHeight: 1080, maxBitrate: 20000000, maxFps: 30,
		hls: true, mpegTs: true
	});
	assert.equal(caps.hevcEvidence, undefined);
	assert.deepEqual(caps.videoCodecs, ['h264']);
});

test('8-bit HEVC alone is evidence for main, not for main10', () => {
	const caps = sanitizeCapabilities({
		videoCodecs: ['h264', 'hevc'], audioCodecs: ['aac'],
		maxWidth: 1920, maxHeight: 1080, maxBitrate: 20000000, maxFps: 30,
		hevcMaxWidth: 1920, hevcMaxHeight: 1080, hevcMaxBitrate: 20000000, hevcMaxFps: 30,
		hevcMain10: false, hevcMaxLevel: 120,
		hevcProfiles: ['main'], hevcPixelFormats: ['yuv420p'],
		hls: true, mpegTs: true
	});
	assert.equal(caps.hevcEvidence, true);
	assert.equal(caps.hevcMain10, false);
	assert.deepEqual(caps.hevcProfiles, ['main']);
});

test('hev1 is offered only when hls.js is not the selected pipeline', () => {
	for (const name of ['app.js', 'share-player.js']) {
		const src = readFileSync(path.join(root, name), 'utf8');
		assert.match(src, /!hlsJs && nativeHls && supported\('video\/mp4; codecs="hev1\.1\.6\.L120\.B0"'\)/,
			`${name} must not advertise hev1 on the hls.js path`);
	}
});
