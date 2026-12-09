import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecordings } from '../recordings.mjs';
import { createRecordingDeletion } from '../recording-deletion.mjs';

// The count must fail OPEN when a source is broken. These pin the sources, not just the
// projection: a malformed 200, a bad page or a truncated page must throw, so the count
// helper turns them into {known:false} instead of a known zero that hides the nav.
const clock = () => Date.parse('2026-12-08T22:00:00Z');
const row = (id, status = 'scheduled') => ({
	id, channel: 1, start_time: '2026-12-09T20:00:00Z', end_time: '2026-12-09T21:00:00Z',
	custom_properties: { status, program: { title: 'Programme ' + id } }
});

function serviceWith(answers) {
	const asked = [];
	const dispatcharr = {
		recordingApi: async (method, path) => {
			asked.push(path);
			if (path.startsWith('/api/channels/channels/')) return [];
			if (typeof answers[path] === 'function') return answers[path](path);
			if (path in answers) return answers[path];
			return [];
		}
	};
	return { service: createRecordings({ dispatcharr, guide: async () => ({}), clock }), asked };
}

test('a non-array recordings body is a failure, not an empty library', async () => {
	const { service } = serviceWith({ '/api/channels/recordings/': { items: [] } });
	await assert.rejects(() => service.list(), error => error.status === 502);
});

test('a bad page is a failure, not a short list', async () => {
	const { service } = serviceWith({
		'/api/channels/recordings/': { results: [row(1)], next: '/api/channels/recordings/?page=2' },
		'/api/channels/recordings/?page=2': { results: null }
	});
	await assert.rejects(() => service.list(), error => error.status === 502);
});

test('an unreadable row is a failure, not a smaller library', async () => {
	const { service } = serviceWith({ '/api/channels/recordings/': [row(1), { channel: 1 }] });
	await assert.rejects(() => service.list(), error => error.status === 502);
});

test('a well-formed list is returned in full', async () => {
	const { service } = serviceWith({ '/api/channels/recordings/': [row(1), row(2, 'completed')] });
	const items = await service.list();
	assert.equal(items.length, 2);
	assert.deepEqual(items.map(item => item.Id), ['dispatch-recording-1', 'dispatch-recording-2']);
});

test('a page-2 list that completes is returned in full', async () => {
	const { service } = serviceWith({
		'/api/channels/recordings/': { results: [row(1)], next: '/api/channels/recordings/?page=2' },
		'/api/channels/recordings/?page=2': { results: [row(2)], next: null }
	});
	const items = await service.list();
	assert.equal(items.length, 2);
});

const deletionWith = jelly => createRecordingDeletion({ jelly, userId: () => 'user-1', recordings: {}, busy: () => false });

test('a missing Jellyfin page is a failure', async () => {
	const jelly = async path => path.includes('/Views')
		? { Items: [{ Id: 'lib-1', Name: 'Recordings' }] }
		: { TotalRecordCount: 1 };
	await assert.rejects(() => deletionWith(jelly).localList(), error => error.status === 502);
});

test('a truncated Jellyfin page is a failure, not a shorter list', async () => {
	const jelly = async path => path.includes('/Views')
		? { Items: [{ Id: 'lib-1', Name: 'Recordings' }] }
		: { Items: [], TotalRecordCount: 1 };
	await assert.rejects(() => deletionWith(jelly).localList(), error => error.status === 502);
});

test('a complete Jellyfin page is returned', async () => {
	const id = 'a'.repeat(32);
	const jelly = async path => path.includes('/Views')
		? { Items: [{ Id: 'lib-1', Name: 'Recordings' }] }
		: { Items: [{ Id: id, Name: 'A recording' }], TotalRecordCount: 1 };
	const items = await deletionWith(jelly).localList();
	assert.equal(items.length, 1);
	assert.equal(items[0].Id, id);
});
