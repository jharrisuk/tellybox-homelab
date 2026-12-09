import test from 'node:test';
import assert from 'node:assert/strict';
import { recordingsCount, recordingsCountSnapshot } from '../recordings.mjs';
import { recordingsCountResult } from '../home-rows.mjs';

const state = State => ({ State });
const REMOTE = [
	state('completed'), state('recording'), state('starting'),
	state('processing'), state('scheduled'), state('scheduled'),
	state('failed'), state('cancelled')
];

test('the snapshot derives count == recorded + scheduled', async () => {
	const result = await recordingsCountSnapshot({ list: async () => REMOTE, localList: async () => [], includeRemote: true, includeLocal: false });
	assert.equal(result.known, true);
	assert.equal(result.recorded, 4);   // completed, recording, starting, processing
	assert.equal(result.scheduled, 2);
	assert.equal(result.count, 6);
	assert.equal(result.count, result.recorded + result.scheduled);
});

test('the home feed shape and the route shape agree on the same read', async () => {
	const feed = await recordingsCountResult(async () => REMOTE);
	const route = await recordingsCount({ list: async () => REMOTE, localList: async () => [], includeRemote: true, includeLocal: false });
	assert.deepEqual(feed, { known: true, count: 6 });
	assert.deepEqual(route, { known: true, recorded: 4, scheduled: 2 });
	assert.equal(feed.count, route.recorded + route.scheduled);
});

test('local recordings are included in both shapes', async () => {
	const local = [{ Id: 'local-1' }, { Id: 'local-2' }];
	const snapshot = await recordingsCountSnapshot({ list: async () => REMOTE, localList: async () => local, includeRemote: true, includeLocal: true });
	assert.equal(snapshot.recorded, 6); // 4 remote + 2 local
	assert.equal(snapshot.scheduled, 2);
	assert.equal(snapshot.count, 8);

	const feed = await recordingsCountResult(async () => REMOTE, { localList: async () => local, includeLocal: true });
	const route = await recordingsCount({ list: async () => REMOTE, localList: async () => local, includeRemote: true, includeLocal: true });
	assert.equal(feed.count, 8);
	assert.equal(feed.count, route.recorded + route.scheduled);
});

test('local recordings are not read when the local source is off', async () => {
	let read = false;
	const snapshot = await recordingsCountSnapshot({
		list: async () => REMOTE,
		localList: async () => { read = true; return [{ Id: 'local-1' }]; },
		includeRemote: true,
		includeLocal: false
	});
	assert.equal(read, false);
	assert.equal(snapshot.count, 6);
});

test('a failing remote source is unknown on both shapes, never zero', async () => {
	const boom = async () => { throw new Error('Dispatcharr down'); };
	assert.deepEqual(await recordingsCountSnapshot({ list: boom, localList: async () => [], includeRemote: true, includeLocal: true }), { known: false });
	assert.deepEqual(await recordingsCountResult(boom), { known: false });
	assert.deepEqual(await recordingsCount({ list: boom, localList: async () => [], includeRemote: true, includeLocal: true }), { known: false });
});

test('a failing local source is unknown too', async () => {
	const result = await recordingsCountSnapshot({
		list: async () => [],
		localList: async () => { throw new Error('Jellyfin down'); },
		includeRemote: true,
		includeLocal: true
	});
	assert.deepEqual(result, { known: false });
});

test('a malformed read is unknown on both shapes', async () => {
	assert.deepEqual(await recordingsCountResult(async () => ({ items: [] })), { known: false });
	assert.deepEqual(await recordingsCount({ list: async () => ({ items: [] }), localList: async () => [], includeRemote: true, includeLocal: false }), { known: false });
});
