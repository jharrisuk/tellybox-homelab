// Small generator CLI for the deterministic media-fixture harness.
// Usage (from the server root):
//   node test/media-fixtures-generate.mjs [--out DIR] [--seconds N]
// Generates every fixture once, prints one JSON line per fixture plus a total
// timing line, and exits non-zero if any required fixture fails. HEVC Main 10
// is reported as "skipped" with a reason when the local ffmpeg cannot encode
// it — that is an explicit skip, never a silent pass.
// With --out the fixtures persist in DIR (TELLYBOX_MEDIA_FIXTURE_ROOT); without
// it they live in a fresh temp dir that is removed on exit.

const args = process.argv.slice(2);
let out = null, seconds = 12;
for (let i = 0; i < args.length; i++) {
	if (args[i] === '--out') out = args[++i];
	else if (args[i] === '--seconds') seconds = Number(args[++i]);
	else { console.error(`unknown argument: ${args[i]}`); process.exit(2); }
}
if (out) process.env.TELLYBOX_MEDIA_FIXTURE_ROOT = out;

const {
	hasFfmpeg, counterH264, irregularH264, hevcMain10, hevcMain10Supported,
	disposeFixtures, generationReport, FixtureUnavailableError,
} = await import('./media-fixtures.mjs');

if (!hasFfmpeg) {
	console.log(JSON.stringify({event: 'unavailable', reason: 'ffmpeg is not on PATH'}));
	process.exit(1);
}

const started = performance.now();
const results = [];
async function emit(name, builder) {
	try {
		const meta = await builder();
		results.push({event: 'fixture', name, file: meta.file, bytes: meta.bytes, sha256: meta.sha256, counter: meta.counter, keyframes: meta.keyframes ?? null});
	} catch (error) {
		if (error instanceof FixtureUnavailableError) results.push({event: 'skipped', name, reason: error.reason});
		else { results.push({event: 'failed', name, reason: String(error.message || error)}); process.exitCode = 1; }
	}
}

await emit('h264-aac-constant-gop', () => counterH264({seconds, gopSeconds: 4}));
await emit('h264-aac-irregular-gop', () => irregularH264({seconds}));
await emit('h264-ac3-remux-source', () => counterH264({seconds, audioCodec: 'ac3', audioChannels: 6}));
await emit('hevc-main10', async () => {
	if (!(await hevcMain10Supported())) throw new FixtureUnavailableError('ffmpeg cannot encode HEVC Main 10');
	return hevcMain10({seconds: Math.min(seconds, 8)});
});

for (const line of results) console.log(JSON.stringify(line));
console.log(JSON.stringify({event: 'total', ms: Math.round(performance.now() - started), perFixtureMs: generationReport()}));
if (!out) await disposeFixtures();
