import test from 'node:test';
import assert from 'node:assert/strict';
import { recordingsCount } from '../recordings.mjs';

const state = State => ({ State });

test('recorded and scheduled are counted separately and failures are ignored', async () => {
	const result = await recordingsCount({
		list: async () => [state('completed'), state('recording'), state('starting'), state('scheduled'), state('failed'), state('cancelled')],
		localList: async () => [],
		includeRemote: true,
		includeLocal: false
	});
	assert.deepEqual(result, { known: true, recorded: 3, scheduled: 1 });
});

test('a local recording counts as recorded', async () => {
	const result = await recordingsCount({
		list: async () => [state('completed')],
		localList: async () => [{ Id: 'local-1' }],
		includeRemote: true,
		includeLocal: true
	});
	assert.deepEqual(result, { known: true, recorded: 2, scheduled: 0 });
});

test('local recordings are not read when the local source is off', async () => {
	let read = false;
	const result = await recordingsCount({
		list: async () => [],
		localList: async () => { read = true; return [{ Id: 'local-1' }]; },
		includeRemote: true,
		includeLocal: false
	});
	assert.equal(read, false);
	assert.deepEqual(result, { known: true, recorded: 0, scheduled: 0 });
});

test('a failing source is unknown, never a known zero', async () => {
	const remote = await recordingsCount({ list: async () => { throw Error('down'); }, localList: async () => [], includeRemote: true, includeLocal: true });
	assert.deepEqual(remote, { known: false });
	const local = await recordingsCount({ list: async () => [], localList: async () => { throw Error('down'); }, includeRemote: true, includeLocal: true });
	assert.deepEqual(local, { known: false });
});

test('a malformed answer is unknown too', async () => {
	const result = await recordingsCount({ list: async () => ({ items: [] }), localList: async () => [], includeRemote: true, includeLocal: true });
	assert.deepEqual(result, { known: false });
});

test('a scheduled recording is scheduled, not recorded', async () => {
	const result = await recordingsCount({ list: async () => [state('scheduled'), state('scheduled')], localList: async () => [], includeRemote: true, includeLocal: false });
	assert.deepEqual(result, { known: true, recorded: 0, scheduled: 2 });
});
