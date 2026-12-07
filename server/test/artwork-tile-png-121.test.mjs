import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, utimesSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { wrapTitle } from '../artwork-text.mjs';
import { placeholderArtwork } from '../artwork-origin.mjs';
import {
	createTileRenderer, escapeDrawtext, escapeFilterValue, isPng,
	tileCacheKey, tileColors, tileFfmpegArgs,
} from '../artwork-tile.mjs';

const PNG_STUB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function tempDir(t, label) {
	const dir = mkdtempSync(path.join(tmpdir(), 'tellybox-tile-' + label + '-'));
	t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch {} });
	return dir;
}

// The disk write is fire-and-forget by design; tests that assert on the file
// wait for the rename to land instead of racing it.
async function waitForFile(file, ms = 2000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (existsSync(file)) return true;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	return existsSync(file);
}

test('titles wrap to at most three lines with an ellipsis, shared with the SVG placeholder', () => {
	const long = 'One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve';
	const lines = wrapTitle(long);
	assert.equal(lines.length, 3);
	assert.match(lines[2], /\u2026$/, 'the truncated last line ends with an ellipsis');
	for (const line of lines) assert.ok(line.length <= 16, line);
	assert.deepEqual(wrapTitle('BBC One'), ['BBC One']);
	assert.deepEqual(wrapTitle(''), [''], 'an empty title still yields one line');
	// The SVG placeholder wraps with the same helper, so both tiles agree.
	const svg = placeholderArtwork(long);
	for (const line of lines) assert.ok(svg.includes(line), line);
	assert.equal((svg.match(/<tspan /g) || []).length, lines.length);
});

test('tile colours are deterministic per name and shaped for the gradient source', () => {
	const a = tileColors('24/7 Missing');
	const b = tileColors('24/7 Missing');
	const c = tileColors('24/7 Music');
	assert.deepEqual(a, b, 'the same channel always gets the same hue');
	assert.notDeepEqual(a, c);
	for (const value of [a.c0, a.c1, c.c0, c.c1]) assert.match(value, /^0x[0-9a-f]{6}$/, value);
	assert.deepEqual(tileColors('  24/7 Missing  '), a, 'the title is trimmed like the SVG placeholder');
	assert.deepEqual(tileColors(''), tileColors('Tellybox'), 'an empty name falls back like the SVG placeholder');
	assert.notEqual(tileColors('24/7 Missing').c0, tileColors('24/7 Missing').c1, 'the two gradient stops differ');
	// The hue matches the SVG placeholder's hue for the same title.
	assert.match(placeholderArtwork('24/7 Missing'), /hsl\(\d+ 30% 17%\)/);
});

test('the cache key is a stable sha1 of name, group and size', () => {
	const key = tileCacheKey('BBC One', { group: '24/7 TV' });
	assert.equal(key, tileCacheKey('BBC One', { group: '24/7 TV' }), 'the key is stable across calls');
	assert.notEqual(key, tileCacheKey('BBC One', { group: '24/7 TV', font: '/different.ttf' }));
	assert.notEqual(key, tileCacheKey('BBC One', { group: '24/7 TV', design: 'next' }));
	assert.notEqual(tileCacheKey('a|b',{group:'c'}), tileCacheKey('a',{group:'b|c'}));
	assert.match(key, /^[a-f0-9]{40}$/);
	assert.notEqual(key, tileCacheKey('BBC One', { group: 'Other' }));
	assert.notEqual(key, tileCacheKey('BBC One', { group: '24/7 TV', width: 300 }));
	assert.notEqual(key, tileCacheKey('BBC One', { group: '24/7 TV', height: 500 }));
	assert.notEqual(key, tileCacheKey('BBC Two', { group: '24/7 TV' }));
});

test('drawtext escaping survives the three ffmpeg parsing levels', () => {
	// Each input character maps to a fixed output; the layer counts were proven
	// against ffmpeg 8.1.4 by rendering text= and textfile= to identical bytes.
	assert.equal(escapeDrawtext(':'), '\\\\:', 'a colon needs two backslashes');
	assert.equal(escapeDrawtext("'"), "\\\\\\'", 'a quote needs three backslashes');
	assert.equal(escapeDrawtext('\\'), '\\\\\\\\\\\\\\\\', 'a backslash needs eight');
	assert.equal(escapeDrawtext('%'), '\\\\\\\\%', 'a percent needs four');
	assert.equal(escapeDrawtext('\n'), '\n', 'a wrapped line break stays a literal newline');
	assert.equal(escapeDrawtext('a,b;c[d]e'), 'a\\,b\\;c\\[d\\]e', 'filtergraph separators are escaped');
	assert.equal(escapeDrawtext('x=y'), 'x=y', 'an equals sign is not special in a value');
	assert.equal(escapeDrawtext('plain text'), 'plain text');
	assert.equal(escapeFilterValue('/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf'), '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf');
	// Escaping is per character, so pieces concatenate.
	const nasty = "a:b'c\\d%e";
	assert.equal(escapeDrawtext(nasty),
		escapeDrawtext('a') + escapeDrawtext(':') + escapeDrawtext('b') + escapeDrawtext("'")
		+ escapeDrawtext('c') + escapeDrawtext('\\') + escapeDrawtext('d') + escapeDrawtext('%') + escapeDrawtext('e'));
});

test('the ffmpeg argv is a plain argument list with no shell layer', () => {
	const argv = tileFfmpegArgs({ name: "MUSIC 001: Canada's Finest", group: '24/7 Concerts' });
	assert.equal(argv[0], 'ffmpeg');
	assert.ok(argv.every(arg => typeof arg === 'string' && arg.length > 0));
	assert.ok(!argv.some(arg => /[|&;$`<>]/.test(arg)), 'no shell metacharacters reach an argument');
	const vf = argv[argv.indexOf('-vf') + 1];
	const title = wrapTitle("MUSIC 001: Canada's Finest").join('\n');
	assert.ok(vf.startsWith('drawtext=fontfile=/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf:text=' + escapeDrawtext(title)), 'the wrapped title is escaped into the filter');
	assert.ok(vf.includes(',drawtext=fontfile=/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf:text=' + escapeDrawtext('24/7 CONCERTS')), 'the group label rides along escaped');
	assert.ok(vf.includes(':fontcolor=0xf5f5f2@0.95:fontsize=34:line_spacing=10:x=(w-text_w)/2:y=(h-text_h)/2'));
	const grad = argv[argv.indexOf('-i') + 1];
	const colors = tileColors("MUSIC 001: Canada's Finest");
	assert.equal(grad, `gradients=s=400x600:c0=${colors.c0}:c1=${colors.c1}:x0=0:y0=0:x1=240:y1=600:seed=42:speed=0`);
	assert.deepEqual(argv.slice(-5), ['-f', 'image2pipe', '-vcodec', 'png', '-']);
	// The exact argv for a simple title, for the release report.
	assert.deepEqual(tileFfmpegArgs({ name: 'Hello', group: '' }), [
		'ffmpeg', '-hide_banner', '-loglevel', 'error',
		'-f', 'lavfi', '-i', `gradients=s=400x600:c0=${tileColors('Hello').c0}:c1=${tileColors('Hello').c1}:x0=0:y0=0:x1=240:y1=600:seed=42:speed=0`,
		'-vf', 'drawtext=fontfile=/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf:text=Hello:fontcolor=0xf5f5f2@0.95:fontsize=34:line_spacing=10:x=(w-text_w)/2:y=(h-text_h)/2',
		'-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
	]);
});

test('an LRU hit answers from memory without a second render', async t => {
	const dir = tempDir(t, 'lru');
	let calls = 0;
	const renderer = createTileRenderer({ cacheDir: dir, run: async argv => { calls++; assert.equal(argv[0], 'ffmpeg'); return PNG_STUB; } });
	const first = await renderer.tilePng('BBC One');
	const second = await renderer.tilePng('BBC One');
	assert.deepEqual(first, PNG_STUB);
	assert.deepEqual(second, first);
	assert.equal(calls, 1, 'the second call is served from the LRU');
	await renderer.tilePng('BBC One', { group: 'Other' });
	assert.equal(calls, 2, 'a different group is a different tile');
});

test('a failing, throwing or lying runner yields null instead of throwing', async t => {
	const dir = tempDir(t, 'fail');
	const rejecting = createTileRenderer({ cacheDir: dir, run: async () => { throw new Error('spawn ENOENT'); } });
	assert.equal(await rejecting.tilePng('BBC One'), null);
	const throwing = createTileRenderer({ cacheDir: dir, run: () => { throw new Error('sync boom'); } });
	assert.equal(await throwing.tilePng('BBC One'), null);
	const lying = createTileRenderer({ cacheDir: dir, run: async () => Buffer.from('definitely not a png') });
	assert.equal(await lying.tilePng('BBC One'), null);
	const empty = createTileRenderer({ cacheDir: dir, run: async () => Buffer.alloc(0) });
	assert.equal(await empty.tilePng('BBC One'), null);
	assert.ok(isPng(PNG_STUB));
	assert.equal(isPng(Buffer.from('nope')), false);
});

test('the disk cache answers after the LRU is cleared', async t => {
	const dir = tempDir(t, 'disk');
	let calls = 0;
	const renderer = createTileRenderer({ cacheDir: dir, run: async () => { calls++; return PNG_STUB; } });
	await renderer.tilePng('BBC One', { group: '24/7 TV' });
	assert.equal(calls, 1);
	const file = path.join(dir, tileCacheKey('BBC One', { group: '24/7 TV' }) + '.png');
	assert.ok(await waitForFile(file), 'the tile lands on disk under its sha1 name');
	renderer.clear();
	const again = await renderer.tilePng('BBC One', { group: '24/7 TV' });
	assert.equal(calls, 1, 'the second call reads the disk cache, not ffmpeg');
	assert.deepEqual(again, PNG_STUB);
});

test('ARTWORK_TILE_CACHE points the disk cache at a temp directory', async t => {
	const dir = tempDir(t, 'env');
	const previous = process.env.ARTWORK_TILE_CACHE;
	process.env.ARTWORK_TILE_CACHE = dir;
	t.after(() => { if (previous === undefined) delete process.env.ARTWORK_TILE_CACHE; else process.env.ARTWORK_TILE_CACHE = previous; });
	let calls = 0;
	const renderer = createTileRenderer({ run: async () => { calls++; return PNG_STUB; } });
	await renderer.tilePng('Env Channel');
	assert.ok(await waitForFile(path.join(dir, tileCacheKey('Env Channel') + '.png')));
	renderer.clear();
	await renderer.tilePng('Env Channel');
	assert.equal(calls, 1, 'the env cache directory is honoured');
});

test('a broken cache directory never breaks the response', async t => {
	const base = tempDir(t, 'broken');
	const blocker = path.join(base, 'blocker');
	writeFileSync(blocker, 'not a directory');
	const renderer = createTileRenderer({ cacheDir: path.join(blocker, 'nested'), run: async () => PNG_STUB });
	assert.deepEqual(await renderer.tilePng('BBC One'), PNG_STUB, 'mkdir fails under a file, the tile still renders');
	assert.deepEqual(await renderer.tilePng('BBC Two'), PNG_STUB, 'and keeps rendering without retrying the directory');
});

test('no more than two renders are in flight at once', async t => {
	const dir = tempDir(t, 'concurrency');
	let active = 0, peak = 0;
	const release = [];
	const renderer = createTileRenderer({ cacheDir: dir, run: async () => {
		active++;
		peak = Math.max(peak, active);
		await new Promise(resolve => release.push(resolve));
		active--;
		return PNG_STUB;
	} });
	const names = Array.from({ length: 8 }, (_, index) => 'Channel ' + index);
	const pending = names.map(name => renderer.tilePng(name));
	for (let done = 0; done < names.length; done++) {
		while (!release.length) await new Promise(resolve => setImmediate(resolve));
		release.shift()();
		await new Promise(resolve => setImmediate(resolve));
	}
	const tiles = await Promise.all(pending);
	assert.equal(peak, 2, 'a grid of cards is queued behind the concurrency limit');
	assert.equal(tiles.length, 8);
	for (const tile of tiles) assert.deepEqual(tile, PNG_STUB);
});

test('concurrent calls for the same tile render once', async t => {
	const dir = tempDir(t, 'dedupe');
	let calls = 0;
	const renderer = createTileRenderer({ cacheDir: dir, run: async () => {
		calls++;
		await new Promise(resolve => setTimeout(resolve, 20));
		return PNG_STUB;
	} });
	const tiles = await Promise.all(Array.from({ length: 5 }, () => renderer.tilePng('Same Channel')));
	assert.equal(calls, 1, 'identical in-flight requests share one render');
	for (const tile of tiles) assert.deepEqual(tile, PNG_STUB);
});

test('bounds queued tile work and disk files and cleans stale owned temp files', async t => {
	const dir = tempDir(t, 'bounded');
	const stale = path.join(dir, 'a'.repeat(40) + '.png.tmp-1-2');
	const unrelated = path.join(dir, 'unrelated.tmp-1-2');
	for (const file of [stale, unrelated]) { writeFileSync(file, 'stale'); utimesSync(file, 1, 1); }
	const renderer = createTileRenderer({cacheDir:dir, maxConcurrent:1, maxPending:1, diskEntries:2, run:async()=>PNG_STUB});
	const initial = await Promise.all(['one','two','three','two'].map(name => renderer.tilePng(name)));
	assert.deepEqual(initial, [PNG_STUB,PNG_STUB,null,PNG_STUB]);
	assert.deepEqual(await renderer.tilePng('four'), PNG_STUB);
	assert.equal(readdirSync(dir).filter(name=>name.endsWith('.png')).length,2);
	assert.equal(existsSync(stale),false);
	assert.equal(existsSync(unrelated),true);
});

test('tile memory and disk quotas also account for bytes', async t => {
	const dir = tempDir(t, 'bytes');
	let calls = 0;
	const renderer = createTileRenderer({cacheDir:dir, memoryBytes:PNG_STUB.length, diskBytes:PNG_STUB.length, run:async()=>{ calls++; return PNG_STUB; }});
	for (const name of ['one','two','one']) await renderer.tilePng(name);
	assert.equal(calls,3);
	assert.equal(readdirSync(dir).filter(name=>name.endsWith('.png')).length,1);
});
