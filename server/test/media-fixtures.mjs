// Deterministic media-fixture harness for the Tellybox server test suite.
//
// Produces small, byte-deterministic media on demand with the `ffmpeg` on PATH
// (override with TELLYBOX_FFMPEG / TELLYBOX_FFPROBE). Every fixture carries:
//   * a burned-in frame counter (drawtext "%{n}" when a system font can be
//     resolved at runtime, otherwise testsrc2's own built-in counter; the mode
//     is reported in the fixture metadata, never silently assumed),
//   * a distinct audio tone per second: second k is a pure sine at
//     440 + 220*k Hz, so a test can prove WHICH audio second arrived,
//   * a provable keyframe grid (constant or deliberately irregular).
//
// Files are generated lazily, once per test-run process, into a fresh temp
// directory (mkdtemp under os.tmpdir()). Nothing is written into the repo, no
// network is used, and no absolute path is fixed: the font is discovered from
// the environment at runtime and copied next to the fixtures so ffmpeg only
// ever sees the relative name `counter.ttf` (cwd is the fixture root).
// Set TELLYBOX_MEDIA_FIXTURE_ROOT to reuse a directory across runs (the
// generator CLI uses this); otherwise each process owns and can dispose its
// own root via disposeFixtures().
//
// ---------------------------------------------------------------------------
// HOW AN EXISTING SKIPPED TEST OPTS IN (for the primary wiring the suite)
// ---------------------------------------------------------------------------
// The skipped playback tests gate on `hasFfmpeg` and build sources through
// test/consolidation-123-vod-fixture.mjs. This module is a drop-in replacement
// for the *source* side of that contract; it does not modify any existing file.
//
// 1. Import instead of (or alongside) the old fixture module:
//      import {
//        hasFfmpeg, counterH264, irregularH264, hevcMain10, hevcMain10Supported,
//        rangeOpener, fileOpener, copyCapabilities, FixtureUnavailableError,
//        decodedFrames, frameHashes, lastDecodableFrame, audioIdentity,
//        audioToneSeconds, keyframeTimes, parsePlaylist, segmentFile,
//        disposeFixtures,
//      } from './media-fixtures.mjs';
//
// 2. Replace the source builder, keeping the test's own assertions:
//      // was: const {file} = await h264Aac({seconds:16});
//      const {file} = await counterH264({seconds:16, gopSeconds:4});
//    The returned {file} is a real Matroska H.264/AAC file with the same shape
//    the old fixtures had (320x180, 25 fps, 4 s GOP, AAC stereo), so
//    createVodPlayer({open:rangeOpener(await readFile(file))}) and
//    player.start(item,{capabilities:copyCapabilities(),quality:20000000})
//    behave exactly as before. copyCapabilities() mirrors the old module's
//    capabilities() overrides object.
//
// 3. Irregular-GOP cases (e.g. "a later irregular GOP is not copied"):
//      const {file} = await irregularH264({seconds:12});
//    keyframeTimes(file) returns the real forced keyframe PTS list; feed it to
//    vodCopySegmentSeconds() to prove the grid fails closed (returns 0).
//
// 4. HEVC Main 10 cases: skip gracefully, never silently pass:
//      test('...', {skip:!hasFfmpeg}, async t => {
//        if(!(await hevcMain10Supported()))
//          return t.skip('local ffmpeg cannot encode HEVC Main 10');
//        const {file} = await hevcMain10({seconds:8});
//        ...
//      });
//    hevcMain10() itself throws FixtureUnavailableError (with .reason) when
//    the encoder is missing, so an unguarded call fails loudly instead of
//    passing on absent media.
//
// 5. Assert on the media the viewer actually receives, not playlist text:
//      const seg = await segmentFile(t, await session.read('segment000000002.ts'), 'last.ts');
//      const frames = decodedFrames(seg);          // decoded pts_time per frame
//      const last   = lastDecodableFrame(seg);     // {ptsTime, md5, count}
//      assert.deepEqual(frameHashes(seg), frameHashes(sourceFile, {ss:8}));
//      assert.equal(audioIdentity(seg).codec_name, 'aac');
//      assert.deepEqual(audioToneSeconds(seg).map(w=>w.toneSecond), [8,9,10,11]);
//      const plan = parsePlaylist((await session.read('index.m3u8')).toString());
//
// 6. Cleanup (optional; the OS temp dir is reclaimed anyway):
//      t.after(disposeFixtures);
//
// A complete worked example lives in test/media-fixtures-harness.test.mjs:
// a 12 s constant-GOP copy must produce exactly 3 segments and the last
// segment must decode to the advertised end with the source's own frames and
// the correct audio seconds.
// ---------------------------------------------------------------------------

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ffmpegBin = process.env.TELLYBOX_FFMPEG || 'ffmpeg';
const ffprobeBin = process.env.TELLYBOX_FFPROBE || 'ffprobe';

/** True when an ffmpeg binary answers -version. Missing binary => false. */
export const hasFfmpeg = (() => {
	try { return spawnSync(ffmpegBin, ['-version'], {timeout: 15000}).status === 0; }
	catch { return false; }
})();

/** Raised when a fixture cannot be built (missing encoder/font). Never skip silently. */
export class FixtureUnavailableError extends Error {
	constructor(reason) { super(reason); this.name = 'FixtureUnavailableError'; this.reason = reason; }
}

// --- fixture root -----------------------------------------------------------

let rootPromise = null;
const cache = new Map();
const timings = new Map();

/** The temp directory every fixture is generated into (created on first use). */
export function fixtureRoot() {
	if (!rootPromise) {
		rootPromise = (async () => {
			const override = process.env.TELLYBOX_MEDIA_FIXTURE_ROOT;
			if (override) { await mkdir(override, {recursive: true}); return override; }
			return mkdtemp(path.join(os.tmpdir(), 'tellybox-media-fixtures-'));
		})();
	}
	return rootPromise;
}

/** Remove every generated fixture and reset the cache (safe to call twice). */
export async function disposeFixtures() {
	if (!rootPromise) return;
	const root = await rootPromise;
	rootPromise = null;
	cache.clear();
	if (!process.env.TELLYBOX_MEDIA_FIXTURE_ROOT) await rm(root, {recursive: true, force: true});
}

/** Per-fixture generation timings in ms, for budget assertions/reporting. */
export function generationReport() { return Object.fromEntries(timings); }

function run(args, {timeout = 60000, cwd} = {}) {
	const result = spawnSync(ffmpegBin, args, {timeout, cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
	if (result.error) throw new Error(`${ffmpegBin} could not run: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`ffmpeg exited ${result.status}: ${String(result.stderr || '').slice(-2000)}`);
	return result;
}

function probeRun(args, {timeout = 30000} = {}) {
	const result = spawnSync(ffprobeBin, args, {timeout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
	if (result.error) throw new Error(`${ffprobeBin} could not run: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`ffprobe exited ${result.status}: ${String(result.stderr || '').slice(-2000)}`);
	return String(result.stdout || '');
}

// --- runtime capability discovery -------------------------------------------

let encoderCache = null;
/** Encoder names reported by `ffmpeg -encoders` (empty when ffmpeg is absent). */
export function encoders() {
	if (!encoderCache) {
		encoderCache = new Set();
		if (hasFfmpeg) {
			try {
				const out = run(['-hide_banner', '-encoders'], {timeout: 15000}).stdout || '';
				for (const line of out.split(/\r?\n/)) {
					const match = /^\s*[A-Z.]{6}\s+([A-Za-z0-9_]+)\s/.exec(line);
					if (match) encoderCache.add(match[1]);
				}
			} catch { /* leave the set empty; callers fail loudly */ }
		}
	}
	return encoderCache;
}

/** Discover a usable font from the environment (no fixed absolute paths). */
async function findFont() {
	const candidates = [];
	if (process.platform === 'win32') {
		const systemRoot = process.env.SystemRoot || process.env.windir;
		if (systemRoot) candidates.push(path.join(systemRoot, 'Fonts', 'arial.ttf'), path.join(systemRoot, 'Fonts', 'segoeui.ttf'));
	} else {
		const dirs = ['/usr/share/fonts', '/usr/local/share/fonts', path.join(os.homedir(), '.fonts'), path.join(os.homedir(), '.local/share/fonts')];
		const walk = async (dir, depth) => {
			if (depth > 4) return;
			let entries = [];
			try { entries = await readdir(dir, {withFileTypes: true}); } catch { return; }
			for (const entry of entries) {
				const full = path.join(dir, entry.name);
				if (entry.isFile() && /\.(ttf|otf)$/i.test(entry.name)) candidates.push(full);
				else if (entry.isDirectory()) await walk(full, depth + 1);
			}
		};
		for (const dir of dirs) await walk(dir, 0);
	}
	for (const candidate of candidates) {
		try { if ((await stat(candidate)).size > 1000) return candidate; } catch { /* keep looking */ }
	}
	return null;
}

let counterPromise = null;
let counterFont = null;
/**
 * 'drawtext' when a burned-in "%{n}" overlay can be encoded, else 'testsrc2'
 * (testsrc2 burns in its own frame counter). Probed once with a 3-frame encode.
 */
export function counterMode() {
	if (!counterPromise) {
		counterPromise = (async () => {
			if (!hasFfmpeg) throw new FixtureUnavailableError('ffmpeg is not on PATH');
			const root = await fixtureRoot();
			const font = await findFont();
			if (!font) return 'testsrc2';
			try {
				await copyFile(font, path.join(root, 'counter.ttf'));
				run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=0.12',
					'-vf', 'drawtext=fontfile=counter.ttf:text=%{n}:fontsize=24:fontcolor=white:x=4:y=4',
					'-frames:v', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
					'-f', 'matroska', 'counter-probe.mkv'], {cwd: root, timeout: 20000});
				await rm(path.join(root, 'counter-probe.mkv'), {force: true});
				counterFont = font;
				return 'drawtext';
			} catch {
				return 'testsrc2';
			}
		})();
	}
	return counterPromise;
}

/** drawtext only ever sees the relative name counter.ttf with cwd at the root. */
async function ensureCounterFont(root) {
	if (!counterFont) return;
	try { await stat(path.join(root, 'counter.ttf')); }
	catch { await copyFile(counterFont, path.join(root, 'counter.ttf')); }
}

let hevc10Promise = null;
/** True when the local ffmpeg can actually encode HEVC Main 10 (probed once). */
export function hevcMain10Supported() {
	if (!hevc10Promise) {
		hevc10Promise = (async () => {
			if (!hasFfmpeg || !encoders().has('libx265')) return false;
			const root = await fixtureRoot();
			try {
				run(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=0.12',
					'-frames:v', '3', '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '28',
					'-pix_fmt', 'yuv420p10le', '-profile:v', 'main10',
					'-x265-params', 'keyint=25:min-keyint=25:scenecut=0:log-level=error',
					'-f', 'matroska', 'hevc10-probe.mkv'], {cwd: root, timeout: 30000});
				await rm(path.join(root, 'hevc10-probe.mkv'), {force: true});
				return true;
			} catch { return false; }
		})();
	}
	return hevc10Promise;
}

// --- fixture generation ------------------------------------------------------

/** Second k of every fixture is a pure tone at this frequency (Hz). */
export function toneFrequency(second) { return 440 + 220 * second; }
export function toneFrequencies(seconds) { return Array.from({length: Math.ceil(seconds)}, (_, k) => toneFrequency(k)); }

function toneExpr() { return '0.25*sin(2*PI*(440+220*floor(t))*t)'; }

function audioInput(seconds, channels) {
	const exprs = Array.from({length: channels}, () => toneExpr()).join('|');
	return `aevalsrc=exprs='${exprs}':s=48000:c=${channels === 6 ? '5.1' : 'stereo'}:d=${seconds}`;
}

const BITEXACT = ['-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact'];

async function build(key, seconds, args, validate) {
	if (!hasFfmpeg) throw new FixtureUnavailableError('ffmpeg is not on PATH');
	if (cache.has(key)) return cache.get(key);
	const promise = (async () => {
		const root = await fixtureRoot();
		if ((await counterMode()) === 'drawtext') await ensureCounterFont(root);
		const started = performance.now();
		const file = path.join(root, key + '.mkv');
		// Write to a private part file and rename, so a concurrent reader (or a
		// second generator process) never sees a half-written fixture.
		const part = path.join(root, `${key}.tmp-${process.pid}.mkv`);
		run(['-v', 'error', '-y', ...args, '-f', 'matroska', part], {cwd: root});
		await rm(file, {force: true});
		await rename(part, file);
		const bytes = await readFile(file);
		if (bytes.length < 1000) throw new Error(`fixture ${key} is suspiciously small (${bytes.length} bytes)`);
		const meta = {
			file, dir: root, key, seconds,
			bytes: bytes.length,
			sha256: createHash('sha256').update(bytes).digest('hex'),
			counter: await counterMode(),
			toneHz: toneFrequencies(seconds),
		};
		if (validate) await validate(meta);
		timings.set(key, Math.round(performance.now() - started));
		return meta;
	})();
	cache.set(key, promise);
	promise.catch(() => cache.delete(key));
	return promise;
}

async function assertDuration(meta, expected, tolerance = 0.2) {
	const declared = formatDuration(meta.file);
	if (!(Math.abs(declared - expected) <= tolerance))
		throw new Error(`fixture ${meta.key} duration ${declared}s is not within ${tolerance}s of ${expected}s`);
}

async function assertKeyframes(meta, expected, tolerance = 0.06) {
	const times = keyframeTimes(meta.file);
	if (times.length !== expected.length)
		throw new Error(`fixture ${meta.key} has ${times.length} keyframes, expected ${expected.length}: ${times}`);
	for (let i = 0; i < expected.length; i++)
		if (Math.abs(times[i] - expected[i]) > tolerance)
			throw new Error(`fixture ${meta.key} keyframe ${i} at ${times[i]}s, expected ~${expected[i]}s`);
	meta.keyframes = times;
}

/**
 * H.264 + AAC with a burned-in frame counter and a distinct tone per second.
 * Default: 320x180, 25 fps, constant 4 s GOP, 12 s, AAC stereo — the shape the
 * consolidation-123 copy tests expect from h264Aac(). audioCodec:'ac3' with
 * audioChannels:6 produces the Remux-case source (video copy, audio convert).
 */
export async function counterH264({seconds = 12, gopSeconds = 4, fps = 25, width = 320, height = 180, audioCodec = 'aac', audioChannels = 2} = {}) {
	if (!encoders().has('libx264')) throw new FixtureUnavailableError('ffmpeg lacks the libx264 encoder');
	if (audioCodec === 'ac3' && !encoders().has('ac3')) throw new FixtureUnavailableError('ffmpeg lacks the ac3 encoder');
	const gop = Math.round(gopSeconds * fps);
	const key = `counter-h264-${audioCodec}${audioChannels}-${width}x${height}-${fps}-${seconds}-${gopSeconds}`;
	const counter = await counterMode();
	const vf = counter === 'drawtext'
		? ['drawtext=fontfile=counter.ttf:text=%{n}:fontsize=48:fontcolor=white:x=10:y=10:box=1:boxcolor=black@0.5']
		: [];
	return build(key, seconds, [
		'-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}:duration=${seconds}`,
		'-f', 'lavfi', '-i', audioInput(seconds, audioChannels),
		'-map', '0:v:0', '-map', '1:a:0',
		...(vf.length ? ['-vf', vf.join(',')] : []),
		'-c:v', 'libx264', '-preset', 'ultrafast', '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0',
		'-pix_fmt', 'yuv420p',
		'-c:a', audioCodec, '-b:a', audioCodec === 'ac3' ? '192k' : '64k', '-ac', String(audioChannels),
		...BITEXACT,
	], async meta => {
		await assertDuration(meta, seconds);
		const expected = [];
		for (let t = 0; t < seconds - 1e-6; t += gopSeconds) expected.push(t);
		await assertKeyframes(meta, expected);
		meta.gopSeconds = gopSeconds;
		meta.fps = fps;
	});
}

/**
 * H.264 + AAC with a deliberately irregular GOP: keyframes are forced at
 * deterministic irregular fractions of the duration (0, 10%, 30%, 43.33%,
 * 70%, 93.33%), so no constant copy grid can be proven from them.
 */
export async function irregularH264({seconds = 12, fps = 25, width = 320, height = 180} = {}) {
	if (!encoders().has('libx264')) throw new FixtureUnavailableError('ffmpeg lacks the libx264 encoder');
	const cuts = [0, 0.1, 0.3, 0.4333, 0.7, 0.9333].map(f => Math.round(f * seconds * fps) / fps);
	const key = `irregular-h264-${width}x${height}-${fps}-${seconds}`;
	const counter = await counterMode();
	const vf = counter === 'drawtext'
		? ['drawtext=fontfile=counter.ttf:text=%{n}:fontsize=48:fontcolor=white:x=10:y=10:box=1:boxcolor=black@0.5']
		: [];
	return build(key, seconds, [
		'-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}:duration=${seconds}`,
		'-f', 'lavfi', '-i', audioInput(seconds, 2),
		'-map', '0:v:0', '-map', '1:a:0',
		...(vf.length ? ['-vf', vf.join(',')] : []),
		'-c:v', 'libx264', '-preset', 'ultrafast', '-g', '1000', '-keyint_min', '1000', '-sc_threshold', '0',
		'-force_key_frames', cuts.join(','),
		'-pix_fmt', 'yuv420p',
		'-c:a', 'aac', '-b:a', '64k', '-ac', '2',
		...BITEXACT,
	], async meta => {
		await assertDuration(meta, seconds);
		await assertKeyframes(meta, cuts, 1 / fps + 0.02);
		const gaps = meta.keyframes.slice(1).map((t, i) => t - meta.keyframes[i]);
		if (Math.max(...gaps) - Math.min(...gaps) < 0.5)
			throw new Error(`fixture ${meta.key} GOP is not meaningfully irregular: ${gaps}`);
		meta.fps = fps;
	});
}

/**
 * HEVC Main 10 (10-bit 4:2:0) + AAC, constant GOP. Throws
 * FixtureUnavailableError when the local ffmpeg cannot encode it; tests should
 * gate on `await hevcMain10Supported()` and call t.skip() with the reason.
 */
export async function hevcMain10({seconds = 8, gopSeconds = 4, fps = 25, width = 320, height = 180} = {}) {
	if (!(await hevcMain10Supported())) throw new FixtureUnavailableError('ffmpeg cannot encode HEVC Main 10 (libx265 missing or 10-bit unsupported)');
	const gop = Math.round(gopSeconds * fps);
	const key = `hevc-main10-${width}x${height}-${fps}-${seconds}-${gopSeconds}`;
	return build(key, seconds, [
		'-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}:duration=${seconds}`,
		'-f', 'lavfi', '-i', audioInput(seconds, 2),
		'-map', '0:v:0', '-map', '1:a:0',
		'-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '28',
		'-pix_fmt', 'yuv420p10le', '-profile:v', 'main10',
		'-x265-params', `keyint=${gop}:min-keyint=${gop}:scenecut=0:open-gop=0:log-level=error`,
		'-c:a', 'aac', '-b:a', '64k', '-ac', '2',
		...BITEXACT,
	], async meta => {
		await assertDuration(meta, seconds);
		const expected = [];
		for (let t = 0; t < seconds - 1e-6; t += gopSeconds) expected.push(t);
		await assertKeyframes(meta, expected);
		const video = streamInfo(meta.file, 'v:0');
		if (video.codec_name !== 'hevc' || !/main 10/i.test(String(video.profile || '')) || video.pix_fmt !== 'yuv420p10le')
			throw new Error(`fixture ${meta.key} is not HEVC Main 10: ${JSON.stringify(video)}`);
		meta.gopSeconds = gopSeconds;
		meta.fps = fps;
	});
}

// --- inspection: what the viewer actually receives ---------------------------

/** Full ffprobe JSON ({streams, format}) for a segment or source file. */
export function probe(file) {
	return JSON.parse(probeRun(['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
}

/** One stream's identity, e.g. streamInfo(seg,'a:0') -> {codec_name, channels,...}. */
export function streamInfo(file, select = 'v:0') {
	const out = probeRun(['-v', 'error', '-select_streams', select, '-show_entries',
		'stream=codec_name,profile,level,pix_fmt,width,height,r_frame_rate,channels,sample_rate,channel_layout', '-of', 'json', file]);
	return JSON.parse(out).streams?.[0] || {};
}

/** Container-declared duration in seconds. */
export function formatDuration(file) {
	return Number(probeRun(['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).trim());
}

/** Real keyframe PTS list (seconds) of the first video stream. */
export function keyframeTimes(file) {
	return probeRun(['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
		'-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file])
		.trim().split(/\r?\n/).map(line => line.replace(/,$/, '').trim()).filter(line => line !== '').map(Number).filter(Number.isFinite);
}

/**
 * Decoded frame timestamps: runs a full decode through the showinfo filter
 * (fps_mode passthrough, so no dup/drop; -copyts, so timestamps stay on the
 * file's own absolute timeline instead of being rebased to zero) and returns
 * [{n, ptsTime, key}] in decode order. These are the frames a viewer sees.
 */
export function decodedFrames(file, {select = '0:v:0'} = {}) {
	const result = run(['-v', 'info', '-copyts', '-i', file, '-map', select, '-an',
		'-vf', 'showinfo', '-fps_mode', 'passthrough', '-f', 'null', '-']);
	const frames = [];
	const text = String(result.stderr || '');
	for (const match of text.matchAll(/n:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:(-?[\d.]+)[\s\S]*?iskey:(\d)/g))
		frames.push({n: Number(match[1]), ptsTime: Number(match[3]), key: match[4] === '1'});
	if (!frames.length) throw new Error(`no frames decoded from ${file}`);
	return frames;
}

/**
 * MD5 of each decoded frame (framemd5). With {ss,count} the decode starts at
 * ss seconds and stops after count frames — compare a segment's hashes with
 * the source's at the same offset to prove bit-identical delivery.
 */
export function frameHashes(file, {ss = 0, count, select = '0:v:0'} = {}) {
	const args = ['-v', 'error'];
	if (ss) args.push('-ss', String(ss));
	args.push('-i', file, '-map', select, '-an');
	if (count) args.push('-frames:v', String(count));
	args.push('-f', 'framemd5', '-');
	const result = run(args);
	return String(result.stdout || '').split(/\r?\n/)
		.filter(line => line && !line.startsWith('#'))
		.map(line => line.split(',').pop().trim());
}

/**
 * The last frame a viewer can decode from this file: its decoded timestamp
 * and MD5, plus the total decodable frame count. Throws if the file decodes
 * to nothing — an empty segment is never reported as success.
 */
export function lastDecodableFrame(file) {
	const frames = decodedFrames(file);
	const hashes = frameHashes(file);
	if (hashes.length !== frames.length)
		throw new Error(`decode disagreement in ${file}: showinfo ${frames.length} frames vs framemd5 ${hashes.length}`);
	const last = frames[frames.length - 1];
	return {count: frames.length, ptsTime: last.ptsTime, key: last.key, md5: hashes[hashes.length - 1]};
}

/** Audio stream identity of a segment/source: codec, channels, rate, layout. */
export function audioIdentity(file) {
	const info = streamInfo(file, 'a:0');
	if (!info.codec_name) throw new Error(`no audio stream in ${file}`);
	return info;
}

function goertzelPower(samples, start, length, frequency, sampleRate) {
	const coeff = 2 * Math.cos(2 * Math.PI * frequency / sampleRate);
	let s1 = 0, s2 = 0;
	for (let i = start; i < start + length; i++) {
		const s0 = samples[i] + coeff * s1 - s2;
		s2 = s1; s1 = s0;
	}
	return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

/**
 * Prove WHICH audio second arrived: decodes the audio to raw mono float and
 * measures the dominant fixture tone (440+220*k Hz) in each 1 s window.
 * Returns [{window, toneSecond, dominantHz, confidence}] per analysable window
 * (the middle of each second is measured, avoiding AAC priming and the tone
 * boundary). confidence is the winning tone's share of total measured power.
 * The candidate set spans source seconds 0..maxToneSecond (default 60), NOT
 * the segment length: a 4 s tail segment carries source seconds 8..11, and
 * its windows must be matched against those tones, not against 0..3.
 */
export function audioToneSeconds(file, {seconds, maxToneSecond = 60} = {}) {
	const sampleRate = 48000;
	// Raw float output must be captured as bytes, not utf8 text.
	const binary = spawnSync(ffmpegBin, ['-v', 'error', '-i', file, '-map', '0:a:0', '-vn',
		'-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-'], {timeout: 60000, maxBuffer: 64 * 1024 * 1024});
	if (binary.error) throw new Error(`${ffmpegBin} could not run: ${binary.error.message}`);
	if (binary.status !== 0) throw new Error(`audio decode failed for ${file}: ${String(binary.stderr || '').slice(-500)}`);
	const buffer = binary.stdout;
	const samples = new Float32Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
	const total = seconds ?? Math.round(samples.length / sampleRate);
	const candidates = toneFrequencies(Math.max(maxToneSecond, total, 1));
	const windows = [];
	for (let w = 0; w < total; w++) {
		const start = w * sampleRate;
		const available = Math.min(sampleRate, samples.length - start);
		if (available < sampleRate * 0.6) break;
		// Measure the middle 60% of the second, away from boundary clicks.
		const from = start + Math.floor(available * 0.2);
		const length = Math.floor(available * 0.6);
		let best = -1, bestPower = -1, sum = 0;
		for (let k = 0; k < candidates.length; k++) {
			const power = goertzelPower(samples, from, length, candidates[k], sampleRate);
			sum += power;
			if (power > bestPower) { bestPower = power; best = k; }
		}
		windows.push({window: w, toneSecond: best, dominantHz: candidates[best], confidence: sum > 0 ? bestPower / sum : 0});
	}
	if (!windows.length) throw new Error(`no analysable audio window in ${file}`);
	return windows;
}

/** Parse an HLS media playlist into {targetDuration, endlist, segments:[{duration,uri}]}. */
export function parsePlaylist(text) {
	const segments = [];
	const lines = String(text).split(/\r?\n/);
	let pending = null;
	for (const line of lines) {
		const inf = /^#EXTINF:([\d.]+)/.exec(line);
		if (inf) { pending = Number(inf[1]); continue; }
		if (pending !== null && line && !line.startsWith('#')) { segments.push({duration: pending, uri: line.trim()}); pending = null; }
	}
	return {
		targetDuration: Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)?.[1] ?? NaN),
		mediaSequence: Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0),
		endlist: /#EXT-X-ENDLIST/.test(text),
		segments,
		durations: segments.map(segment => segment.duration),
	};
}

// --- player wiring helpers (same contract as the existing fixture module) ----

/** In-memory range opener for createVodPlayer({open}). */
export function rangeOpener(bytes, {onRequest} = {}) {
	return async (source, {range} = {}) => {
		const parts = range?.match(/^bytes=(\d+)-(\d*)$/), first = parts ? Number(parts[1]) : 0;
		const last = parts && parts[2] ? Math.min(bytes.length - 1, Number(parts[2])) : bytes.length - 1;
		const data = bytes.subarray(first, last + 1);
		onRequest?.({range: range || null, first, last, size: data.length});
		return new Response(data, {status: parts ? 206 : 200, headers: {'Content-Type': 'video/x-matroska', 'Content-Length': String(last - first + 1), 'Accept-Ranges': 'bytes', ...(parts ? {'Content-Range': `bytes ${first}-${last}/${bytes.length}`} : {})}});
	};
}

/** File-backed range opener (for large sources that should not sit in RAM). */
export function fileOpener(file) {
	return async (source, {range} = {}) => {
		const {open} = await import('node:fs/promises');
		const handle = await open(file, 'r');
		try {
			const {size} = await handle.stat();
			const parts = range?.match(/^bytes=(\d+)-(\d*)$/), first = parts ? Number(parts[1]) : 0;
			const last = parts && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1;
			const length = Math.max(0, last - first + 1), buffer = Buffer.alloc(length);
			if (length) await handle.read(buffer, 0, length, first);
			return new Response(buffer, {status: parts ? 206 : 200, headers: {'Content-Type': 'video/x-matroska', 'Content-Length': String(length), 'Accept-Ranges': 'bytes', ...(parts ? {'Content-Range': `bytes ${first}-${last}/${size}`} : {})}});
		} finally { await handle.close(); }
	};
}

/** Web-shaped client capabilities that admit H.264/HEVC copy (fail-closed shape). */
export function copyCapabilities(overrides = {}) {
	return {videoCodecs: ['hevc', 'h264'], audioCodecs: ['aac'],
		maxWidth: 1920, maxHeight: 1080, maxBitrate: 20000000, maxFps: 30,
		hevcMaxWidth: 1920, hevcMaxHeight: 1080, hevcMaxBitrate: 20000000, hevcMaxFps: 30,
		hevcMaxLevel: 186, hevcProfiles: ['main', 'main10'], hevcPixelFormats: ['yuv420p', 'yuv420p10le'], hevcEvidence: true,
		hevcMain10: false, hls: true, mpegTs: true, ...overrides};
}

/** Write produced segment bytes to a fresh temp file for probing; auto-cleanup. */
export async function segmentFile(t, bytes, name) {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'media-fixtures-seg-'));
	t.after(() => rm(dir, {recursive: true, force: true}));
	const file = path.join(dir, name);
	await writeFile(file, bytes);
	return file;
}
