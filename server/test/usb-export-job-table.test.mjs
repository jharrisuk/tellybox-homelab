/* The USB export job table must never evict live work.
 *
 * `start()` used to delete the oldest entry whenever the table passed 64. If
 * that entry was queued or running, its cancel and job lookups started
 * returning 404, the per-volume exclusion stopped seeing it, and the copy kept
 * writing with nothing tracking it. Only finished jobs may be evicted; when
 * every slot holds live work the new job is refused with the existing busy
 * error.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createUsbExport } from '../usb-export.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const ACTIVE = ['queued', 'running', 'cancelling'];

async function waitFor(predicate, label) {
	const deadline = Date.now() + 10000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
		await delay(5);
	}
}

async function fixture() {
	const root = await mkdtemp(path.join(tmpdir(), 'tellybox-export-jobs-'));
	const media = path.join(root, 'media');
	const usb = path.join(root, 'usb');
	await mkdir(media, { recursive: true });
	await mkdir(usb, { recursive: true });
	const file = path.join(media, 'Film.mkv');
	await writeFile(file, 'small media file');
	return { root, media, usb, file };
}

function volume(mountPoint, minor, source) {
	return { major: '8', minor, mountPoint, fsType: 'ext4', source, removable: true, usb: true };
}

const item = file => [{ path: file, name: 'Film.mkv', folder: 'Film' }];

test('the job table evicts a finished job and keeps the live one', async t => {
	const f = await fixture();
	const second = path.join(f.root, 'usb-b');
	await mkdir(second, { recursive: true });
	let hanging = false, release = null;
	const exportManager = createUsbExport({
		directory: f.root, mediaRoots: [f.media], usbRoot: f.usb,
		volumeProvider: async () => [volume(f.usb, '1', '/dev/sda1'), volume(second, '2', '/dev/sdb1')],
		createReadStreamImpl: (file, options) => hanging
			? (async function* () {
				await new Promise(resolve => { release = resolve; });
				yield Buffer.alloc(1024);
			})()
			: createReadStream(file, options)
	});
	t.after(async () => { await rm(f.root, { recursive: true, force: true }); });

	const volumes = (await exportManager.status()).volumes;
	const first = volumes.find(entry => entry.name === 'usb');
	const other = volumes.find(entry => entry.name === 'usb-b');
	assert.ok(first && other);

	const finished = [];
	for (let index = 0; index < 63; index++) {
		// A destination name is fixed when the plan is made, so each export needs
		// a fresh plan once the previous file exists.
		const plan = await exportManager.plan({ volumeId: first.id, items: item(f.file) });
		const job = exportManager.start(plan.id, { confirmed: true });
		finished.push(job.id);
		await waitFor(() => !ACTIVE.includes(exportManager.job(job.id).status), 'finished export ' + index);
		assert.equal(exportManager.job(job.id).status, 'complete');
	}

	hanging = true;
	const otherPlan = await exportManager.plan({ volumeId: other.id, items: item(f.file) });
	const live = exportManager.start(otherPlan.id, { confirmed: true });
	await waitFor(() => exportManager.job(live.id).status === 'running' && Boolean(release), 'the hanging export');

	// The table now holds 63 finished jobs and one live job. A new job may only
	// take the place of a finished one.
	const replacementPlan = await exportManager.plan({ volumeId: first.id, items: item(f.file) });
	const replacement = exportManager.start(replacementPlan.id, { confirmed: true });
	assert.throws(() => exportManager.job(finished[0]), /Export job not found/, 'the oldest finished job is evicted');
	assert.ok(exportManager.job(finished[1]), 'other finished jobs are retained');
	assert.ok(exportManager.job(live.id), 'the running export is never evicted');
	assert.equal(exportManager.job(replacement.id).volumeId, first.id);

	for (const id of [live.id, replacement.id]) await exportManager.cancel(id);
	release();
	await waitFor(() => [live.id, replacement.id].every(id => !ACTIVE.includes(exportManager.job(id).status)), 'cleanup');
});

test('a full table of live jobs refuses a new export instead of dropping one', async t => {
	const f = await fixture();
	let release = null, streams = 0;
	const volumes = Array.from({ length: 65 }, (_, index) =>
		volume(f.usb, String(index + 1), '/dev/sd' + String.fromCharCode(97 + (index % 26)) + index));
	const exportManager = createUsbExport({
		directory: f.root, mediaRoots: [f.media], usbRoot: f.usb,
		volumeProvider: async () => volumes,
		createReadStreamImpl: () => {
			if (streams++ === 0) {
				return (async function* () {
					await new Promise(resolve => { release = resolve; });
					yield Buffer.alloc(1024);
				})();
			}
			return (async function* () {})();
		}
	});
	t.after(async () => { await rm(f.root, { recursive: true, force: true }); });

	const listed = (await exportManager.status()).volumes;
	assert.equal(listed.length, 65);
	const started = [];
	for (let index = 0; index < 64; index++) {
		const plan = await exportManager.plan({ volumeId: listed[index].id, items: item(f.file) });
		started.push(exportManager.start(plan.id, { confirmed: true }));
	}
	await waitFor(() => exportManager.job(started[0].id).status === 'running' && Boolean(release), 'the hanging export');

	const overflow = await exportManager.plan({ volumeId: listed[64].id, items: item(f.file) });
	assert.throws(() => exportManager.start(overflow.id, { confirmed: true }),
		/Another export is already running on this USB drive\./,
		'a full table of live jobs refuses the new export');
	for (const job of started) assert.ok(exportManager.job(job.id), 'no live job was dropped');

	for (const job of started) await exportManager.cancel(job.id);
	release();
	await waitFor(() => started.every(job => !ACTIVE.includes(exportManager.job(job.id).status)), 'cleanup');
});
