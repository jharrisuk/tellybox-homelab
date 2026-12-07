import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAgentClient } from '../agent-client.mjs';

async function stub(handler) {
	const requests = [];
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
		requests.push({ method: req.method, url: req.url, headers: req.headers, body });
		const reply = handler(req, body) || {};
		res.writeHead(reply.status || 200, { 'Content-Type': reply.type || 'application/json' });
		res.end(reply.body === undefined ? '' : (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)));
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const client = createAgentClient({ url: `http://127.0.0.1:${server.address().port}`, password: 'secret-pass' });
	return {
		client,
		requests,
		close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })
	};
}

test('create unwraps data and sends agent, location, permissions and title', async t => {
	const s = await stub(() => ({ body: { data: { id: 'ses_9', agent: 'family' } } }));
	t.after(s.close);
	const created = await s.client.create({ agent: 'family', directory: '/workspace', permissions: [{ action: 'read', resource: '*', effect: 'allow' }], title: 'Tellybox help' });
	assert.equal(created.id, 'ses_9');
	const request = s.requests[0];
	assert.equal(request.method, 'POST');
	assert.equal(request.url, '/api/session');
	assert.equal(request.body.agent, 'family');
	assert.deepEqual(request.body.location, { directory: '/workspace' });
	assert.equal(request.body.title, 'Tellybox help');
	assert.equal(Array.isArray(request.body.permissions), true);
	assert.equal(request.headers.authorization, 'Basic ' + Buffer.from('opencode:secret-pass').toString('base64'));
});

test('prompt sends only text and unwraps the inbox item', async t => {
	const s = await stub(() => ({ body: { data: { id: 'msg_1' } } }));
	t.after(s.close);
	const result = await s.client.prompt('ses_9', 'why is it buffering?');
	assert.equal(result.id, 'msg_1');
	assert.deepEqual(s.requests[0].body, { text: 'why is it buffering?' });
	assert.equal(s.requests[0].url, '/api/session/ses_9/prompt');
});

test('permission reply sends decision, not reply', async t => {
	const s = await stub(() => ({ body: { ok: true } }));
	t.after(s.close);
	await s.client.reply('ses_9', 'per_1', 'always');
	assert.deepEqual(s.requests[0].body, { decision: 'always' });
	assert.equal(s.requests[0].url, '/api/session/ses_9/permission/per_1/reply');
});

test('events repeats types instead of comma-joining them', async t => {
	const s = await stub(() => ({ type: 'text/event-stream', body: '' }));
	t.after(s.close);
	await s.client.events(['session.text.delta', 'session.idle']);
	const url = new URL(s.requests[0].url, 'http://x');
	assert.deepEqual(url.searchParams.getAll('types'), ['session.text.delta', 'session.idle']);
	assert.equal(s.requests[0].headers.accept, 'text/event-stream');
});

test('messages returns the data array and interrupt is bodyless', async t => {
	const s = await stub(() => ({ body: { data: [{ type: 'user' }], cursor: { next: null } } }));
	t.after(s.close);
	const messages = await s.client.messages('ses_9');
	assert.equal(messages.data.length, 1);
	await s.client.interrupt('ses_9');
	assert.equal(s.requests[1].method, 'POST');
	assert.equal(s.requests[1].url, '/api/session/ses_9/interrupt');
	assert.equal(s.requests[1].body, null);
});

test('a non-2xx response throws a status without leaking the body', async t => {
	const s = await stub(() => ({ status: 503, body: 'upstream secret detail' }));
	t.after(s.close);
	await assert.rejects(s.client.info(), error => {
		assert.equal(error.status, 503);
		assert.doesNotMatch(error.message, /secret/);
		return true;
	});
});
