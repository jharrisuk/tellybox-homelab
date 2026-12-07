import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, stat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hashHue, wrapTitle } from './artwork-text.mjs';

// A PNG tile for a channel with no logo. The web renders the SVG placeholder
// fine, but the Android TV and phone apps decode artwork with BitmapFactory,
// which has no SVG codec, so those clients fell back to plain title text.
// This renders the same design (name-derived gradient, three-line title,
// group label) as a 400x600 PNG with the ffmpeg that ships in the image.
// Everything here is best effort: any failure returns null and the caller
// serves the SVG placeholder instead. Never throw at the caller.

const TILE_WIDTH = 400;
const TILE_HEIGHT = 600;
const RENDER_TIMEOUT_MS = 5000;
const MAX_CONCURRENT_RENDERS = 2;
const LRU_ENTRIES = 256;
const MAX_PNG_BYTES = 4 * 1024 * 1024;
const TITLE_MAX_CHARS = 16;
const TITLE_MAX_LINES = 3;

export function tileFont() {
	return process.env.ARTWORK_TILE_FONT || '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf';
}

export function tileCommand() {
	return process.env.ARTWORK_TILE_FFMPEG || 'ffmpeg';
}

export function tileCacheDir() {
	return process.env.ARTWORK_TILE_CACHE || path.join(process.env.HOMELAB_DATA || '/config', 'artwork-tiles');
}

function hslToHex(hue, saturation, lightness) {
	const s = saturation / 100;
	const l = lightness / 100;
	const k = n => (n + hue / 30) % 12;
	const a = s * Math.min(l, 1 - l);
	const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
	const byte = n => Math.round(255 * f(n)).toString(16).padStart(2, '0');
	return `0x${byte(0)}${byte(8)}${byte(4)}`;
}

// Same hue rule as the SVG placeholder, expressed as the two 0xRRGGBB stops
// the ffmpeg gradients source wants, so a channel keeps one stable colour.
export function tileColors(name) {
	const title = String(name || '').trim() || 'Tellybox';
	const hue = hashHue(title);
	return { c0: hslToHex(hue, 30, 17), c1: hslToHex((hue + 24) % 360, 34, 9) };
}

// Escaping for a value embedded in a filtergraph option. Three parsing levels
// each consume one layer of backslash escaping (verified against ffmpeg 8.1.4
// by rendering text= and textfile= and comparing the PNG bytes):
//   1. the filtergraph: , ; [ ] separate filters and chains and ' opens a quote;
//   2. the filter options: : separates options;
//   3. drawtext text expansion: \ escapes the next character and %{...} expands.
// The argv goes straight to spawn(), so there is no shell level to escape for.
export function escapeFilterValue(value) {
	return String(value)
		.replace(/\\/g, '\\\\').replace(/:/g, '\\:')
		.replace(/\\/g, '\\\\').replace(/[,;[\]]/g, c => '\\' + c).replace(/'/g, "\\\\\\'");
}

export function escapeDrawtext(text) {
	return escapeFilterValue(String(text).replace(/\\/g, '\\\\').replace(/%/g, '\\%'));
}

export function tileCacheKey(name, { group = '', width = TILE_WIDTH, height = TILE_HEIGHT, font = tileFont(), design = 'tile-v2' } = {}) {
	return createHash('sha1').update(JSON.stringify([design, font, name, group, width, height])).digest('hex');
}

// Full argv, binary first. The gradient is pinned (seed, speed, endpoints) so
// the same channel always renders the same bytes, which keeps caches honest.
export function tileFfmpegArgs({ name, group = '', width = TILE_WIDTH, height = TILE_HEIGHT, font = tileFont(), command = tileCommand() } = {}) {
	const title = String(name || '').trim() || 'Tellybox';
	const { c0, c1 } = tileColors(title);
	const text = wrapTitle(title, TITLE_MAX_CHARS, TITLE_MAX_LINES).map(escapeDrawtext).join('\n');
	const fontOption = `fontfile=${escapeFilterValue(font)}`;
	const filters = [`drawtext=${fontOption}:text=${text}:fontcolor=0xf5f5f2@0.95:fontsize=34:line_spacing=10:x=(w-text_w)/2:y=(h-text_h)/2`];
	const label = String(group).toUpperCase().slice(0, 28);
	if (label) filters.push(`drawtext=${fontOption}:text=${escapeDrawtext(label)}:fontcolor=0xf5f5f2@0.42:fontsize=16:x=(w-text_w)/2:y=h-56`);
	return [command,
		'-hide_banner', '-loglevel', 'error',
		'-f', 'lavfi', '-i', `gradients=s=${width}x${height}:c0=${c0}:c1=${c1}:x0=0:y0=0:x1=${Math.round(width * 0.6)}:y1=${height}:seed=42:speed=0`,
		'-vf', filters.join(','),
		'-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'];
}

export function isPng(buffer) {
	return Buffer.isBuffer(buffer) && buffer.length > 8
		&& buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
}

// The real runner: spawn with an argv array, never a shell, hard timeout that
// kills the child, stdout captured as the PNG.
export function spawnRunner(argv, { timeoutMs = RENDER_TIMEOUT_MS } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
		const chunks = [];
		let bytes = 0;
		let done = false;
		const timer = setTimeout(() => settle(Object.assign(new Error('Tile render timed out.'), { name: 'TimeoutError' }), true), timeoutMs);
		function settle(error, kill) {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (kill) { try { child.kill('SIGKILL'); } catch {} }
			reject(error);
		}
		child.stdout.on('data', chunk => {
			bytes += chunk.length;
			if (bytes > MAX_PNG_BYTES) return settle(new Error('Tile render output too large.'), true);
			chunks.push(chunk);
		});
		child.stderr.on('data', () => {});
		child.on('error', error => settle(error, false));
		child.on('close', code => {
			if (code !== 0) return settle(new Error(`ffmpeg exited with code ${code}.`), false);
			const png = Buffer.concat(chunks, bytes);
			if (!isPng(png)) return settle(new Error('ffmpeg did not produce a PNG.'), false);
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(png);
		});
	});
}

// run(argv, { timeoutMs }) resolves with the PNG buffer or rejects. Tests
// inject a fake; the default spawns ffmpeg.
export function createTileRenderer({ run = spawnRunner, cacheDir = null, maxConcurrent = MAX_CONCURRENT_RENDERS, lruEntries = LRU_ENTRIES, maxPending = 32, diskEntries = 2048, diskBytes = 64 * 1024 * 1024, memoryBytes = 16 * 1024 * 1024, timeoutMs = RENDER_TIMEOUT_MS } = {}) {
	const lru = new Map();
	const inFlight = new Map();
	const queue = [];
	let active = 0;
	let dirPromise = null;
	let dirBroken = false;
	let writeCounter = 0;
	const diskKeys = new Map();
	let usedDiskBytes = 0, usedMemoryBytes = 0;
	let diskWriter = Promise.resolve();

	// Only manage files created by this cache. Leave recent temp files alone
	// so another process can finish its atomic rename across a rolling restart.
	async function indexDisk(dir) {
		const saved = [];
		for (const entry of await readdir(dir, {withFileTypes:true})) {
			if (!entry.isFile()) continue;
			const match = /^([a-f0-9]{40})\.png(\.tmp-\d+-\d+)?$/.exec(entry.name);
			if (!match) continue;
			const file = path.join(dir, entry.name);
			const info = await stat(file).catch(() => null);
			if (!info) continue;
			if (match[2]) {
				if (Date.now() - info.mtimeMs > 3600000) await unlink(file).catch(() => {});
			} else if (info.size > MAX_PNG_BYTES) await unlink(file);
			else saved.push([match[1], info.mtimeMs, info.size]);
		}
		saved.sort((a,b) => a[1] - b[1]);
		for (const [key,,size] of saved) { diskKeys.set(key,size); usedDiskBytes += size; }
		await trimDisk(dir, diskEntries, diskBytes);
		return dir;
	}

	async function trimDisk(dir, limit, budget) {
		while (diskKeys.size > limit || usedDiskBytes > budget) {
			const oldest = diskKeys.keys().next().value;
			await unlink(path.join(dir, oldest + '.png')).catch(error => {
				if (error.code !== 'ENOENT') throw error;
			});
			usedDiskBytes -= diskKeys.get(oldest);
			diskKeys.delete(oldest);
		}
	}

	async function ensureDirectory() {
		if (dirBroken) return null;
		const dir = cacheDir || tileCacheDir();
		if (!dirPromise) {
			dirPromise = mkdir(dir, { recursive: true, mode: 0o700 })
				.then(() => indexDisk(dir))
				.catch(() => { dirBroken = true; dirPromise = null; return null; });
		}
		return dirPromise;
	}

	function remember(key, png) {
		if (lru.has(key)) { usedMemoryBytes -= lru.get(key).length; lru.delete(key); }
		lru.set(key, png);
		usedMemoryBytes += png.length;
		while (lru.size > lruEntries || usedMemoryBytes > memoryBytes) {
			const oldest = lru.keys().next().value;
			usedMemoryBytes -= lru.get(oldest).length;
			lru.delete(oldest);
		}
	}

	function acquire() {
		if (active < maxConcurrent) { active += 1; return Promise.resolve(); }
		return new Promise(resolve => queue.push(resolve));
	}

	function release() {
		const next = queue.shift();
		if (next) next();
		else active -= 1;
	}

	async function writeCache(dir, key, png) {
		const target = path.join(dir, `${key}.png`);
		const temp = `${target}.tmp-${process.pid}-${writeCounter++}`;
		try {
			if (diskKeys.delete(key)) {
				// A replaced or externally removed entry must be re-indexed.
				usedDiskBytes = [...diskKeys.values()].reduce((sum, bytes) => sum + bytes, 0);
			}
			await trimDisk(dir, diskEntries - 1, diskBytes - png.length);
			await writeFile(temp, png, { mode: 0o600 });
			await rename(temp, target);
			diskKeys.set(key, png.length);
			usedDiskBytes += png.length;
		} catch {
			try { await unlink(temp); } catch {}
		}
	}

	async function render(name, group, width, height, key) {
		const dir = await ensureDirectory();
		if (dir && diskKeys.has(key)) {
			try {
				const cached = await readFile(path.join(dir, `${key}.png`));
				if (isPng(cached)) { remember(key, cached); return cached; }
			} catch {}
		}
		await acquire();
		try {
			const png = await run(tileFfmpegArgs({ name, group, width, height }), { timeoutMs });
			if (!isPng(png)) return null;
			remember(key, png);
			if (dir && diskEntries > 0 && png.length <= diskBytes) {
				diskWriter = diskWriter.then(() => writeCache(dir, key, png));
				await diskWriter;
			}
			return png;
		} catch {
			return null;
		} finally {
			release();
		}
	}

	async function tilePng(name, { group = '', width = TILE_WIDTH, height = TILE_HEIGHT } = {}) {
		const key = tileCacheKey(name, { group, width, height });
		const hit = lru.get(key);
		if (hit) { remember(key, hit); return hit; }
		const pending = inFlight.get(key);
		if (pending) return pending;
		if (inFlight.size >= maxConcurrent + maxPending) return null;
		const job = render(name, group, width, height, key).finally(() => inFlight.delete(key));
		inFlight.set(key, job);
		return job;
	}

	return { tilePng, clear: () => { lru.clear(); usedMemoryBytes = 0; } };
}

export const tilePng = createTileRenderer().tilePng;
