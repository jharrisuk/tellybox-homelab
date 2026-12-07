/* XMLTV export of the rolling guide archive (GET /guide.xml).
 *
 * The feed must be well-formed XMLTV 1.0, escape all text, clamp history to
 * seven days, map archive UUID keys to the tvg-id Dispatcharr matches on, and
 * stay LAN-only without a viewer session. Upstreams are stubbed; no real
 * Dispatcharr or network host is contacted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import sax from 'sax';
import { createXmltvGuide, installXmltvGuide, isLanGuideRequest, xmltvStamp } from '../guide-xmltv.mjs';
import { createGuideArchive } from '../guide-archive.mjs';
import { parseEpg } from '../dispatcharr-guide.mjs';

const HOUR = 3600000, DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-28T12:00:00Z');
const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const iso = ms => new Date(ms).toISOString();
const row = (id, name, start, end, extra = {}) => ({ Id: id, Name: name, StartDate: iso(start), EndDate: iso(end), ...extra });
const fakeGuide = channels => ({ archive: async () => ({ channels, available: true, stale: false }) });
const render = async xmltv => { let text = ''; for (const chunk of xmltv.serialize(await xmltv.collect())) text += chunk; return text; };

// Strict parse: any well-formedness error throws. CDATA is refused outright so
// the escaping requirement cannot be sidestepped.
function parseXml(text) {
	const parser = sax.parser(true, { trim: false, normalize: false });
	const channels = [], programmes = [];
	let current = null, field = null, depth = 0, fieldDepth = 0;
	parser.onerror = error => { throw error; };
	parser.ondoctype = () => { throw Error('The export must not carry a doctype.'); };
	parser.oncdata = () => { throw Error('The export must escape text, not use CDATA.'); };
	parser.onopentag = tag => {
		depth++;
		if (tag.name === 'channel') current = { id: tag.attributes.id, names: [] };
		else if (tag.name === 'programme') current = { channel: tag.attributes.channel, start: tag.attributes.start, stop: tag.attributes.stop, fields: {} };
		else if (current && ['display-name', 'title', 'sub-title', 'episode-num', 'category', 'date'].includes(tag.name) && !field) {
			field = { name: tag.name, text: '', system: tag.attributes.system }; fieldDepth = depth;
		}
	};
	parser.ontext = value => { if (field) field.text += value; };
	parser.onclosetag = name => {
		if (field && depth === fieldDepth) {
			if (field.name === 'display-name') current.names.push(field.text);
			else current.fields[field.name] = { text: field.text, system: field.system };
			field = null;
		}
		if (name === 'channel') { channels.push(current); current = null; }
		if (name === 'programme') { programmes.push(current); current = null; }
		depth--;
	};
	parser.write(text).close();
	return { channels, programmes };
}

test('xmltvStamp renders UTC XMLTV timestamps', () => {
	assert.equal(xmltvStamp(Date.parse('2026-11-28T20:00:00Z')), '20261128200000 +0000');
	assert.equal(xmltvStamp(Date.parse('2026-01-02T03:04:05Z')), '20260102030405 +0000');
});

test('the export is well-formed XMLTV and maps archive UUIDs to tvg-ids with escaped names', async () => {
	const lineup = [
		{ id: UUID_A, name: 'BBC ONE & <Two> "HD"', number: '1', group: 'UK | Entertainment', epgId: 'bbc.one&<test>', logo: '/api/channels/logos/42/cache/', nonstop: false },
		{ id: UUID_B, name: 'ITV1', number: '3', group: 'UK | Entertainment', epgId: 'itv1', nonstop: false }
	];
	const guide = fakeGuide([
		{ Id: 'dispatch-live-' + UUID_A, Name: lineup[0].name, programmes: [
			row(UUID_A + ':' + (NOW - 2 * HOUR), 'News & Weather <Tonight>', NOW - 2 * HOUR, NOW - HOUR,
				{ EpisodeTitle: 'Episode "One" & Two', ParentIndexNumber: 2, IndexNumber: 5, Overview: 'http://secret.example/stream?token=abc' }),
			row(UUID_A + ':' + (NOW - 6 * DAY), 'Old film', NOW - 6 * DAY, NOW - 6 * DAY + 2 * HOUR, { IsMovie: true, ProductionYear: 1998 })
		] },
		{ Id: 'dispatch-live-' + UUID_B, Name: 'ITV1', programmes: [row(UUID_B + ':' + (NOW - 3 * HOUR), 'Quiz', NOW - 3 * HOUR, NOW - 2 * HOUR)] }
	]);
	const text = await render(createXmltvGuide({ guide, channels: async () => lineup, clock: () => NOW }));
	assert.ok(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<tv'));
	assert.ok(text.includes('BBC ONE &amp; &lt;Two&gt; &quot;HD&quot;'), 'display names escape markup');
	assert.ok(text.includes('News &amp; Weather &lt;Tonight&gt;'), 'titles escape markup');
	assert.ok(text.includes('bbc.one&amp;&lt;test&gt;'), 'channel ids escape markup in attributes');
	const parsed = parseXml(text);
	assert.deepEqual(parsed.channels.map(c => c.id), ['bbc.one&<test>', 'itv1'], 'channel id is the tvg-id, not the archive UUID');
	assert.deepEqual(parsed.channels[0].names, ['BBC ONE & <Two> "HD"']);
	assert.equal(parsed.programmes.length, 3);
	const news = parsed.programmes.find(p => p.fields.title.text === 'News & Weather <Tonight>');
	assert.equal(news.channel, 'bbc.one&<test>');
	assert.equal(news.start, '20261128100000 +0000');
	assert.equal(news.stop, '20261128110000 +0000');
	assert.equal(news.fields['sub-title'].text, 'Episode "One" & Two');
	assert.equal(news.fields['episode-num'].text, '1 . 4 . 0/1');
	assert.equal(news.fields['episode-num'].system, 'xmltv_ns');
	const film = parsed.programmes.find(p => p.fields.title.text === 'Old film');
	assert.equal(film.fields.category.text, 'Movie');
	assert.equal(film.fields.date.text, '1998');
	// No credentials, stream URLs, artwork routes or request metadata leak.
	for (const secret of ['secret.example', 'token=abc', 'http', '/proxy/', '/api/channels/logos', UUID_A]) assert.ok(!text.includes(secret), 'the export must not contain ' + secret);
});

test('XML-invalid control characters are stripped from text', async () => {
	const lineup = [{ id: UUID_A, name: 'Bad\u0007\u0000Chars', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: lineup[0].name, programmes: [row('p1', 'Title\u000BHere', NOW - HOUR, NOW)] }]);
	const text = await render(createXmltvGuide({ guide, channels: async () => lineup, clock: () => NOW }));
	const parsed = parseXml(text);
	assert.deepEqual(parsed.channels[0].names, ['BadChars']);
	assert.equal(parsed.programmes[0].fields.title.text, 'TitleHere');
});

test('lone surrogates and XML noncharacters never poison the document', async () => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [
		row('p2', 'Bad\uFFFE', NOW - 3 * HOUR, NOW - 2 * HOUR),
		row('p1', 'Bad\uD800', NOW - HOUR, NOW)
	] }]);
	const parsed = parseXml(await render(createXmltvGuide({ guide, channels: async () => lineup, clock: () => NOW })));
	assert.deepEqual(parsed.programmes.map(p => p.fields.title.text), ['Bad', 'Bad\uFFFD']);
});

test('overlapping rows for a shared tvg-id collapse to the earliest programme', async () => {
	const archive = createGuideArchive({ clock: () => NOW, retentionDays: 8 });
	archive.merge([
		{ Id: 'dispatch-live-' + UUID_A, programmes: [row('a1', 'First', NOW - 2 * HOUR, NOW - HOUR)] },
		{ Id: 'dispatch-live-' + UUID_B, programmes: [row('b1', 'Late overlap', NOW - 90 * 60000, NOW - 30 * 60000)] }
	]);
	const lineup = [
		{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false },
		{ id: UUID_B, name: 'BBC ONE HD', number: '2', group: 'UK', epgId: 'bbc1', nonstop: false }
	];
	const parsed = parseXml(await render(createXmltvGuide({
		guide: { archive: async () => ({ channels: archive.snapshot([
			{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [] },
			{ Id: 'dispatch-live-' + UUID_B, Name: 'BBC ONE HD', programmes: [] }
		]) }) }, channels: async () => lineup, clock: () => NOW
	})));
	assert.deepEqual(parsed.programmes.map(p => p.fields.title.text), ['First']);
});

test('history is clamped to seven days and to what the archive holds', async () => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const slots = [
		['eight days', NOW - 8 * DAY, NOW - 8 * DAY + HOUR, false],
		['ends before the floor', NOW - 7 * DAY - 2 * HOUR, NOW - 7 * DAY - HOUR, false],
		['starts before the floor, ends inside', NOW - 7 * DAY - HOUR, NOW - 7 * DAY + HOUR, true],
		['six days', NOW - 6 * DAY, NOW - 6 * DAY + HOUR, true],
		['just ended', NOW - HOUR, NOW, true],
		['live horizon', NOW + HOUR, NOW + 2 * HOUR, true]
	];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: slots.map(([name, start, end]) => row(name, name, start, end)) }]);
	const xmltv = createXmltvGuide({ guide, channels: async () => lineup, clock: () => NOW });
	assert.equal(xmltv.windowDays, 7);
	const parsed = parseXml(await render(xmltv));
	assert.deepEqual(parsed.programmes.map(p => p.fields.title.text), slots.filter(s => s[3]).map(s => s[0]));
	// A larger configured window never exceeds seven days; a smaller one holds.
	const wide = createXmltvGuide({ guide, channels: async () => lineup, clock: () => NOW, days: 30 });
	assert.equal(wide.windowDays, 7);
	assert.equal(parseXml(await render(wide)).programmes.length, 4);
	const narrow = createXmltvGuide({ guide, channels: async () => lineup, clock: () => NOW, days: 2 });
	assert.equal(narrow.windowDays, 2);
	assert.deepEqual(parseXml(await render(narrow)).programmes.map(p => p.fields.title.text), ['just ended', 'live horizon']);
});

test('an empty archive and an empty lineup still produce valid XMLTV', async () => {
	const empty = createXmltvGuide({ guide: fakeGuide([]), channels: async () => [], clock: () => NOW });
	assert.equal(await render(empty), '<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="Tellybox">\n</tv>\n');
	assert.deepEqual(parseXml(await render(empty)), { channels: [], programmes: [] });
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const noHistory = createXmltvGuide({ guide: fakeGuide([]), channels: async () => lineup, clock: () => NOW });
	const parsed = parseXml(await render(noHistory));
	assert.equal(parsed.channels.length, 1, 'channel identity survives an empty archive');
	assert.equal(parsed.programmes.length, 0);
});

test('a real archive keyed by UUID maps through the playlist; shared tvg-ids merge and unmatched channels drop', async () => {
	const archive = createGuideArchive({ clock: () => NOW, retentionDays: 8 });
	archive.merge([
		{ Id: 'dispatch-live-' + UUID_A, programmes: [row(UUID_A + ':' + (NOW - 2 * HOUR), 'Match of the Day', NOW - 2 * HOUR, NOW - HOUR)] },
		{ Id: 'dispatch-live-' + UUID_B, programmes: [
			row(UUID_B + ':' + (NOW - 2 * HOUR), 'Match of the Day', NOW - 2 * HOUR, NOW - HOUR),
			row(UUID_B + ':' + (NOW - 4 * HOUR), 'Different show', NOW - 4 * HOUR, NOW - 3 * HOUR)
		] },
		{ Id: 'dispatch-live-' + UUID_C, programmes: [row(UUID_C + ':1', 'Nonstop row', NOW - 2 * HOUR, NOW - HOUR)] },
		{ Id: 'dispatch-live-' + UUID_D, programmes: [row(UUID_D + ':1', 'No tvg-id row', NOW - 2 * HOUR, NOW - HOUR)] },
		{ Id: 'dispatch-live-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', programmes: [row('orphan:1', 'Orphan row', NOW - 2 * HOUR, NOW - HOUR)] }
	]);
	const snapshot = archive.snapshot([
		{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [row(UUID_A + ':' + (NOW - 1800000), 'Live now', NOW - 1800000, NOW + 1800000)] },
		{ Id: 'dispatch-live-' + UUID_B, Name: 'BBC ONE HD', programmes: [] }
	]);
	const lineup = [
		{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false },
		{ id: UUID_B, name: 'BBC ONE HD', number: '2', group: 'UK', epgId: 'bbc1', nonstop: false },
		{ id: UUID_C, name: '24/7 Nonstop', number: '3', group: '24/7 TV', epgId: 'nonstop', nonstop: true },
		{ id: UUID_D, name: 'No EPG', number: '4', group: 'UK', epgId: '', nonstop: false }
	];
	const xmltv = createXmltvGuide({ guide: { archive: async () => ({ channels: snapshot }) }, channels: async () => lineup, clock: () => NOW });
	const parsed = parseXml(await render(xmltv));
	assert.deepEqual(parsed.channels.map(c => [c.id, c.names[0]]), [['bbc1', 'BBC ONE']], 'one channel per tvg-id, first playlist row owns the name');
	assert.deepEqual(parsed.programmes.map(p => p.fields.title.text), ['Different show', 'Match of the Day', 'Live now'], 'shared slots dedupe; the live row folds in');
	assert.ok(parsed.programmes.every(p => p.channel === 'bbc1'));
});

test('the export round-trips through Tellybox own parseEpg on the same tvg-id', async () => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK | Entertainment', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [
		row(UUID_A + ':' + (NOW - 2 * HOUR), 'Newsnight', NOW - 2 * HOUR, NOW - HOUR, { EpisodeTitle: 'Episode 5', ParentIndexNumber: 2, IndexNumber: 5 }),
		row(UUID_A + ':' + (NOW - 6 * DAY), 'Film', NOW - 6 * DAY, NOW - 6 * DAY + 2 * HOUR, { IsMovie: true, ProductionYear: 1998 })
	] }]);
	const text = await render(createXmltvGuide({ guide, channels: async () => lineup, clock: () => NOW }));
	const parsed = await parseEpg([Buffer.from(text)], lineup, NOW, 7);
	assert.equal(parsed.invalid, 0);
	assert.equal(parsed.conflicts, 0);
	const programmes = parsed.channels[0].programmes;
	assert.deepEqual(programmes.map(p => p.Name), ['Film', 'Newsnight']);
	assert.equal(programmes[1].StartDate, iso(NOW - 2 * HOUR));
	assert.equal(programmes[1].EndDate, iso(NOW - HOUR));
	assert.equal(programmes[1].EpisodeTitle, 'Episode 5');
	assert.equal(programmes[1].ParentIndexNumber, 2);
	assert.equal(programmes[1].IndexNumber, 5);
	assert.equal(programmes[0].IsMovie, true);
	assert.equal(programmes[0].ProductionYear, 1998);
});

test('the LAN guard accepts private peers on the local entry only', () => {
	const req = (address, localPort = 8082, headers = {}, hostname = address) => ({ socket: { remoteAddress: address, localPort }, headers, hostname });
	for (const address of ['127.0.0.1', '::1', '10.1.2.3', '172.16.5.6', '192.168.1.10', '::ffff:192.168.1.10'])
		assert.equal(isLanGuideRequest(req(address), 8082), true, address);
	for (const address of ['8.8.8.8', '::ffff:8.8.8.8', '2001:4860:4860::8888', '', '100.64.1.2', 'fd00::5'])
		assert.equal(isLanGuideRequest(req(address), 8082), false, address);
	assert.equal(isLanGuideRequest(req('127.0.0.1', 8082, {}, 'example.com'), 8082), false, 'a public Host through a local proxy is refused');
	assert.equal(isLanGuideRequest(req('127.0.0.1', 8082, {}, 'tellybox.local'), 8082), false, 'a DNS Host is not trusted');
	assert.equal(isLanGuideRequest(req('127.0.0.1', 8083), 8082), false, 'the remote entry port is refused');
	for (const headers of [{ 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'for=127.0.0.1' }, { 'cf-connecting-ip': '127.0.0.1' }, { 'x-forwarded-proto': 'https' }])
		assert.equal(isLanGuideRequest(req('127.0.0.1', 8082, headers), 8082), false, 'forwarded requests are refused');
});

test('GET /guide.xml streams XMLTV with a short cache; HEAD has no body; other methods and non-LAN callers are refused', { timeout: 30000 }, async t => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [row('p1', 'Newsnight', NOW - HOUR, NOW + HOUR)] }]);
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	installXmltvGuide(app, { guide, channels: async () => lineup, clock: () => NOW, localPort: port, token: 'tok' });
	// A second entry port sharing the same app must refuse the feed.
	const remote = http.createServer(app);
	remote.listen(0, '127.0.0.1');
	await once(remote, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); remote.closeAllConnections(); remote.close(); });
	const base = 'http://127.0.0.1:' + port;

	const response = await fetch(base + '/guide.xml?token=tok');
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-type'), 'application/xml; charset=utf-8');
	assert.equal(response.headers.get('cache-control'), 'no-store');
	const parsed = parseXml(await response.text());
	assert.deepEqual(parsed.channels.map(c => c.id), ['bbc1']);
	assert.equal(parsed.programmes[0].fields.title.text, 'Newsnight');

	const head = await fetch(base + '/guide.xml?token=tok', { method: 'HEAD' });
	assert.equal(head.status, 200);
	assert.equal(head.headers.get('content-type'), 'application/xml; charset=utf-8');
	assert.equal(head.headers.get('cache-control'), 'no-store');
	assert.equal(await head.text(), '', 'HEAD carries no body');

	const post = await fetch(base + '/guide.xml?token=tok', { method: 'POST' });
	assert.equal(post.status, 405);
	assert.equal(post.headers.get('allow'), 'GET, HEAD');

	assert.equal((await fetch(base + '/guide.xml?token=tok', { headers: { 'X-Forwarded-For': '8.8.8.8' } })).status, 403);
	assert.equal((await fetch(base + '/guide.xml?token=tok', { headers: { 'cf-connecting-ip': '127.0.0.1' } })).status, 403);
	assert.equal((await fetch('http://127.0.0.1:' + remote.address().port + '/guide.xml?token=tok')).status, 403, 'the non-local entry port is refused');
});

test('an empty programme set returns 503 and is never cached', async t => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [] }]);
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	installXmltvGuide(app, { guide, channels: async () => lineup, clock: () => NOW, localPort: port, token: 'tok' });
	t.after(() => { server.closeAllConnections(); server.close(); });
	const response = await fetch('http://127.0.0.1:' + port + '/guide.xml?token=tok');
	assert.equal(response.status, 503);
	assert.equal(response.headers.get('cache-control'), 'no-store');
	assert.equal(await response.text(), '');
});

test('the feed is disabled when GUIDE_TOKEN is not configured', async t => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [row('p1', 'Newsnight', NOW - HOUR, NOW + HOUR)] }]);
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	installXmltvGuide(app, { guide, channels: async () => lineup, clock: () => NOW, localPort: port });
	t.after(() => { server.closeAllConnections(); server.close(); });
	assert.equal((await fetch('http://127.0.0.1:' + port + '/guide.xml')).status, 503, 'no configured credential means no feed');
});

test('a stale archive is refused even when its rows cover now', async t => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const archive = {
		available: false,
		stale: true,
		channels: [{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [row('p1', 'Cached', NOW - HOUR, NOW + HOUR)] }]
	};
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	installXmltvGuide(app, { guide: { archive: async () => archive }, channels: async () => lineup, clock: () => NOW, localPort: port, token: 'tok' });
	t.after(() => { server.closeAllConnections(); server.close(); });
	assert.equal((await fetch('http://127.0.0.1:' + port + '/guide.xml?token=tok')).status, 503, 'a stale snapshot must not replace the guide');
});

test('a configured GUIDE_TOKEN is required, even from the LAN', async t => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [row('p1', 'Newsnight', NOW - HOUR, NOW + HOUR)] }]);
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	installXmltvGuide(app, { guide, channels: async () => lineup, clock: () => NOW, localPort: port, token: 's3cret-token' });
	t.after(() => { server.closeAllConnections(); server.close(); });
	const base = 'http://127.0.0.1:' + port + '/guide.xml';
	assert.equal((await fetch(base)).status, 403, 'no token is refused');
	assert.equal((await fetch(base + '?token=wrong')).status, 403, 'a wrong token is refused');
	const ok = await fetch(base + '?token=s3cret-token');
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get('cache-control'), 'no-store');
});

test('a feed with only historical rows is refused', async t => {
	const lineup = [{ id: UUID_A, name: 'BBC ONE', number: '1', group: 'UK', epgId: 'bbc1', nonstop: false }];
	const guide = fakeGuide([{ Id: 'dispatch-live-' + UUID_A, Name: 'BBC ONE', programmes: [row('p1', 'Old', NOW - 4 * HOUR, NOW - 3 * HOUR)] }]);
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	installXmltvGuide(app, { guide, channels: async () => lineup, clock: () => NOW, localPort: port, token: 'tok' });
	t.after(() => { server.closeAllConnections(); server.close(); });
	const response = await fetch('http://127.0.0.1:' + port + '/guide.xml?token=tok');
	assert.equal(response.status, 503, 'history without a current programme must not replace the guide');
	assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('a feed that lost most current coverage is refused', async t => {
	const ids = [UUID_A, UUID_B, UUID_C, UUID_D];
	const lineup = ids.map((id, index) => ({ id, name: 'Channel ' + index, number: String(index + 1), group: 'UK', epgId: 'ch' + index, nonstop: false }));
	const archived = ids.map((id, index) => ({
		Id: 'dispatch-live-' + id,
		Name: 'Channel ' + index,
		programmes: [index === 0 ? row('c' + index, 'Live', NOW - HOUR, NOW + HOUR) : row('c' + index, 'Old', NOW - 4 * HOUR, NOW - 3 * HOUR)]
	}));
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	installXmltvGuide(app, { guide: fakeGuide(archived), channels: async () => lineup, clock: () => NOW, localPort: port, token: 'tok' });
	t.after(() => { server.closeAllConnections(); server.close(); });
	assert.equal((await fetch('http://127.0.0.1:' + port + '/guide.xml?token=tok')).status, 503);
});

test('a thousand channels over seven days serialize in bounded per-channel chunks', { timeout: 60000 }, async t => {
	const count = 1000, perDay = 24;
	const lineup = [], archived = [];
	for (let i = 0; i < count; i++) {
		const id = 'uuid-' + i, epgId = 'channel-' + i;
		lineup.push({ id, name: 'Channel ' + i, number: String(i + 1), group: 'UK', epgId, nonstop: false });
		const programmes = [];
		for (let slot = 0; slot < 7 * perDay; slot++) {
			const end = NOW + 30 * 60000 - slot * HOUR, start = end - HOUR;
			programmes.push(row(id + ':' + start, 'Show ' + slot, start, end));
		}
		archived.push({ Id: 'dispatch-live-' + id, Name: 'Channel ' + i, programmes });
	}
	const xmltv = createXmltvGuide({ guide: fakeGuide(archived), channels: async () => lineup, clock: () => NOW });
	const rssBefore = process.memoryUsage().rss, started = Date.now();
	const groups = await xmltv.collect();
	let bytes = 0, maxChunk = 0, chunks = 0, programmes = 0;
	for (const chunk of xmltv.serialize(groups)) {
		bytes += Buffer.byteLength(chunk);
		maxChunk = Math.max(maxChunk, chunk.length);
		chunks++;
		programmes += (chunk.match(/<programme /g) || []).length;
		assert.ok(!chunk.includes('http') && !chunk.includes('/proxy/'), 'no stream URLs at scale');
	}
	const rssDelta = process.memoryUsage().rss - rssBefore, elapsed = Date.now() - started;
	assert.equal(groups.length, count);
	assert.equal(programmes, count * 7 * perDay);
	assert.equal(chunks, 2 * count + 2, 'header, one channel block and one programme block per channel, footer');
	assert.ok(maxChunk < 128 * 1024, 'no single chunk approaches the whole document: ' + maxChunk);
	t.diagnostic(`1000 channels x 168 programmes: ${(bytes / 1048576).toFixed(1)} MiB in ${chunks} chunks, largest ${(maxChunk / 1024).toFixed(1)} KiB, RSS delta ${(rssDelta / 1048576).toFixed(1)} MiB, ${elapsed} ms`);
});

test('the route streams a thousand-channel week without buffering the whole document', { timeout: 60000 }, async t => {
	const count = 1000;
	const lineup = [], archived = [];
	for (let i = 0; i < count; i++) {
		const id = 'uuid-' + i;
		lineup.push({ id, name: 'Channel ' + i, number: String(i + 1), group: 'UK', epgId: 'channel-' + i, nonstop: false });
		archived.push({ Id: 'dispatch-live-' + id, Name: 'Channel ' + i, programmes: [row(id + ':1', 'Show', NOW - HOUR, NOW + HOUR)] });
	}
	const app = express();
	const server = http.createServer(app);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	installXmltvGuide(app, { guide: fakeGuide(archived), channels: async () => lineup, clock: () => NOW, localPort: server.address().port, token: 'tok' });
	t.after(() => { server.closeAllConnections(); server.close(); });
	const response = await fetch('http://127.0.0.1:' + server.address().port + '/guide.xml?token=tok');
	assert.equal(response.status, 200);
	// Count channels and programmes in one pass over the streamed body. Each
	// carry is shorter than its tag, so a split tag is counted exactly once.
	let channels = 0, programmes = 0, carryChannel = '', carryProgramme = '';
	const decoder = new TextDecoder();
	for await (const chunk of response.body) {
		const text = decoder.decode(chunk, { stream: true });
		const channelText = carryChannel + text, programmeText = carryProgramme + text;
		for (let index = channelText.indexOf('<channel '); index !== -1; index = channelText.indexOf('<channel ', index + 9)) channels++;
		for (let index = programmeText.indexOf('<programme '); index !== -1; index = programmeText.indexOf('<programme ', index + 11)) programmes++;
		carryChannel = channelText.slice(-8);
		carryProgramme = programmeText.slice(-10);
	}
	assert.equal(channels, count);
	assert.equal(programmes, count);
});

test('the real server serves /guide.xml to an unauthenticated LAN caller and keeps the auth gate elsewhere', { timeout: 45000 }, async t => {
	const directory = mkdtempSync(path.join(tmpdir(), 'tellybox-guide-xmltv-'));
	let origin = '';
	const stamp = ms => {
		const date = new Date(ms), pad = value => String(value).padStart(2, '0');
		return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())} +0000`;
	};
	const upstream = http.createServer((request, response) => {
		const url = new URL(request.url, origin);
		if (url.pathname === '/output/m3u') {
			const text = '#EXTM3U\n#EXTINF:-1 tvg-id="bbc1" tvg-chno="1" group-title="UK | Entertainment",BBC ONE\n' + origin + '/proxy/ts/stream/' + UUID_A + '/\n';
			response.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
			return response.end(text);
		}
		if (url.pathname === '/output/epg') {
			const now = Date.now();
			const xml = '<tv>'
				+ `<programme channel="bbc1" start="${stamp(now - 2 * HOUR)}" stop="${stamp(now - HOUR)}"><title>Archive Match</title></programme>`
				+ `<programme channel="bbc1" start="${stamp(now - 30 * 60000)}" stop="${stamp(now + 30 * 60000)}"><title>Live Now</title></programme>`
				+ `<programme channel="bbc1" start="${stamp(now + HOUR)}" stop="${stamp(now + 2 * HOUR)}"><title>Tonight</title></programme>`
				+ '</tv>';
			response.writeHead(200, { 'Content-Type': 'application/xml' });
			return response.end(xml);
		}
		response.writeHead(200, { 'Content-Type': 'application/json' });
		return response.end(JSON.stringify({ results: [], next: null }));
	});
	upstream.listen(0, '127.0.0.1');
	await once(upstream, 'listening');
	origin = 'http://127.0.0.1:' + upstream.address().port;
	const local = http.createServer();
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	Object.assign(process.env, {
		NODE_ENV: 'test', AUTH_DIR: directory, DATA_DIR: directory, CATALOGUE_CACHE_DIR: directory,
		DISPATCHARR_URL: origin, JELLYFIN_URL: 'http://127.0.0.1:1', PORT: String(local.address().port),
		LOCAL_HOSTS: '127.0.0.1', LOCAL_NETWORKS: '127.0.0.0/8', PUBLIC_ORIGIN: 'https://remote.test',
		GUIDE_TOKEN: 'test-guide-token'
	});
	writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({ userId: 'fixture', token: 'fixture-only' }));
	writeFileSync(path.join(directory, 'dispatcharr.json'), JSON.stringify({ key: 'fixture-only' }));
	writeFileSync(path.join(directory, 'capabilities.json'), JSON.stringify({
		jellyfin: false, library: false, live: true, nonstop: false, vod: false, recordings: false,
		catchup: false, discover: false, comingSoon: false, introdb: false, subtitles: false
	}));
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (input, options) => {
		const url = String(input?.url || input);
		if (url.startsWith('http://127.0.0.1:')) return realFetch(input, options);
		return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
	};
	const { app } = await import('../server.mjs');
	local.on('request', app);
	// A second entry port stands in for the remote entry: the same app, but
	// not the configured local port, so locality and the feed guard both fail.
	const remote = http.createServer();
	remote.listen(0, '127.0.0.1');
	await once(remote, 'listening');
	remote.on('request', app);
	t.after(() => {
		globalThis.fetch = realFetch;
		local.closeAllConnections(); local.close();
		remote.closeAllConnections(); remote.close();
		upstream.closeAllConnections(); upstream.close();
		try { rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch {}
	});
	const base = 'http://127.0.0.1:' + local.address().port;

	// No cookie, no app token: the feed is readable from the LAN local entry
	// with the configured source credential.
	const response = await fetch(base + '/guide.xml?token=test-guide-token');
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-type'), 'application/xml; charset=utf-8');
	assert.equal(response.headers.get('cache-control'), 'no-store');
	const text = await response.text();
	const parsed = parseXml(text);
	assert.deepEqual(parsed.channels.map(c => [c.id, c.names[0]]), [['bbc1', 'BBC ONE']]);
	const titles = parsed.programmes.map(p => p.fields.title.text);
	assert.ok(titles.includes('Archive Match'), 'the archived past programme is exported');
	assert.ok(titles.includes('Tonight'), 'the live horizon folds in');
	for (const secret of ['fixture-only', '/proxy/ts/stream', origin, 'X-API-Key']) assert.ok(!text.includes(secret), 'the export must not contain ' + secret);

	const head = await fetch(base + '/guide.xml?token=test-guide-token', { method: 'HEAD' });
	assert.equal(head.status, 200);
	assert.equal(await head.text(), '');

	// The viewer gate still protects everything else, and the feed itself is
	// refused on any entry other than the configured local port.
	const remoteBase = 'http://127.0.0.1:' + remote.address().port;
	assert.equal((await fetch(remoteBase + '/api/web/live-guide')).status, 401);
	assert.equal((await fetch(remoteBase + '/guide.xml?token=test-guide-token')).status, 403);
});
