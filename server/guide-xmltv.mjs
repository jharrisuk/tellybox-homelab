// XMLTV export of the rolling guide archive.
//
// Dispatcharr replaces an EPG source's whole programme set on every refresh,
// so pointing it at this feed gives catch-up a stable seven-day window built
// from Tellybox's own archive instead of the upstream's retention.
//
// Identifier mapping: the archive is keyed by 'dispatch-live-<stream uuid>',
// but Dispatcharr matches an XMLTV channel id against the channel's tvg-id
// (EPGData.tvg_id) — the same key parseEpg already uses for listings. Each
// archive channel is therefore mapped through the live playlist to its tvg-id
// and display name. Channels without a tvg-id cannot match and are omitted;
// channels sharing a tvg-id merge into one XMLTV channel.
//
// The feed carries only channel names and programme metadata: no credentials,
// stream URLs or request headers. No guide token exists, so the route is
// unauthenticated and served on the local entry to LAN addresses only.
import { BlockList } from 'node:net';
import { timingSafeEqual } from 'node:crypto';

const DAY = 86400000;
const MAX_DAYS = 7;
const DRAIN_IDLE_MS = 30_000;

// XML 1.0 forbids most control characters, U+FFFE/U+FFFF and lone
// surrogates. toWellFormed() replaces unpaired surrogates with U+FFFD while
// preserving valid pairs (emoji); the regex strips the rest.
const xmlText = value => String(value ?? '')
	.toWellFormed()
	.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
	.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]));

const pad = value => String(value).padStart(2, '0');
export function xmltvStamp(ms) {
	const date = new Date(ms);
	return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())} +0000`;
}

export function createXmltvGuide({ guide, channels, clock = Date.now, days = MAX_DAYS }) {
	const windowDays = Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(days)) || MAX_DAYS));
	// One XMLTV channel per tvg-id, in playlist (channel number) order. The
	// first playlist row owns the display name; programmes dedupe on the same
	// start:end:title key the live parse uses. History is clamped to the window;
	// current and future rows come from the live parse's own horizon.
	async function collectWithState() {
		const [data, lineup] = await Promise.all([guide.archive(), channels()]);
		const archived = new Map((data?.channels || []).map(channel => [channel.Id, channel]));
		const floor = clock() - windowDays * DAY;
		const groups = new Map();
		for (const channel of Array.isArray(lineup) ? lineup : []) {
			if (!channel?.id || channel.nonstop || !channel.epgId) continue;
			const id = String(channel.epgId);
			let group = groups.get(id);
			if (!group) { group = { id, name: String(channel.name || id), programmes: new Map() }; groups.set(id, group); }
			for (const programme of archived.get('dispatch-live-' + channel.id)?.programmes || []) {
				const start = Date.parse(programme.StartDate), end = Date.parse(programme.EndDate);
				if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end <= floor) continue;
				group.programmes.set(start + ':' + end + ':' + programme.Name, { start, end, programme });
			}
		}
		const output = [...groups.values()].map(group => {
			const sorted = [...group.programmes.values()].sort((a, b) => a.start - b.start || a.end - b.end || String(a.programme.Name).localeCompare(String(b.programme.Name)));
			// Collapse overlaps before export: Dispatcharr's parser drops both
			// sides of a conflict, so a merged tvg-id with offset schedules
			// would otherwise lose real programmes. Keep the earliest row.
			const programmes = [];
			let lastEnd = 0;
			for (const item of sorted) {
				if (item.start < lastEnd) continue;
				programmes.push(item);
				lastEnd = item.end;
			}
			return { id: group.id, name: group.name, programmes };
		});
		// A stale cache built after an upstream failure must not replace
		// Dispatcharr's guide, even if its surviving rows cover the current hour.
		return { groups: output, fresh: data?.available !== false && data?.stale !== true };
	}
	async function collect() {
		return (await collectWithState()).groups;
	}
	// Yield one channel block at a time so a week of a thousand channels never
	// becomes one giant string. Channels first, then programmes, per XMLTV.
	// No DOCTYPE: Tellybox's own parseEpg refuses doctypes, and the feed must
	// stay parseable by it as well as by Dispatcharr.
	function* serialize(groups) {
		yield '<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="Tellybox">\n';
		for (const group of groups) yield `<channel id="${xmlText(group.id)}"><display-name lang="en">${xmlText(group.name)}</display-name></channel>\n`;
		for (const group of groups) {
			let block = '';
			for (const { start, end, programme } of group.programmes) {
				block += `<programme channel="${xmlText(group.id)}" start="${xmltvStamp(start)}" stop="${xmltvStamp(end)}"><title lang="en">${xmlText(programme.Name)}</title>`;
				if (programme.EpisodeTitle) block += `<sub-title lang="en">${xmlText(programme.EpisodeTitle)}</sub-title>`;
				if (Number.isInteger(programme.ParentIndexNumber) && programme.ParentIndexNumber >= 1 && Number.isInteger(programme.IndexNumber) && programme.IndexNumber >= 1)
					block += `<episode-num system="xmltv_ns">${programme.ParentIndexNumber - 1} . ${programme.IndexNumber - 1} . 0/1</episode-num>`;
				if (programme.IsMovie === true) block += '<category lang="en">Movie</category>';
				if (/^(?:19|20)\d{2}$/.test(String(programme.ProductionYear ?? ''))) block += `<date>${programme.ProductionYear}</date>`;
				block += '</programme>\n';
			}
			if (block) yield block;
		}
		yield '</tv>\n';
	}
	return { collect, collectWithState, serialize, windowDays };
}

// LAN-only: the local entry port, a private/loopback peer, a private/loopback
// Host header and no forwarded headers. A local reverse proxy that forwards a
// public Host cannot expose the feed. Tailscale/CGNAT (100.64/10) and IPv6 ULA
// are deliberately not trusted; Dispatcharr reaches this over plain LAN IPv4.
const lanAddresses = new BlockList();
for (const [address, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]]) lanAddresses.addSubnet(address, bits, 'ipv4');
lanAddresses.addAddress('::1', 'ipv6');
const isLanAddress = value => {
	const address = String(value || '').replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
	if (!address) return false;
	return lanAddresses.check(address, address.includes(':') ? 'ipv6' : 'ipv4');
};
export function isLanGuideRequest(req, localPort) {
	if (req.socket?.localPort !== localPort) return false;
	if (Object.keys(req.headers || {}).some(name => name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('cf-'))) return false;
	if (!isLanAddress(req.socket?.remoteAddress)) return false;
	const host = String(req.hostname || '');
	return host === 'localhost' || isLanAddress(host);
}

export function installXmltvGuide(app, { guide, channels, clock = Date.now, days = MAX_DAYS, localPort = 8082, token = '', minCurrentRatio = 0.5 }) {
	const xmltv = createXmltvGuide({ guide, channels, clock, days });
	const lanOnly = (req, res, next) => isLanGuideRequest(req, localPort) ? next() : res.sendStatus(403);
	const allowedToken = String(token || '');
	const tokenOk = value => {
		const given = Buffer.from(String(value || ''));
		const expected = Buffer.from(allowedToken);
		return given.length === expected.length && timingSafeEqual(given, expected);
	};
	// A dedicated source credential is required in addition to the LAN guard:
	// with no GUIDE_TOKEN the feed is disabled rather than falling back to the
	// weaker network-only boundary.
	const credential = (req, res, next) => {
		if (!allowedToken) return res.status(503).end();
		return tokenOk(req.query?.token) ? next() : res.sendStatus(403);
	};
	app.get('/guide.xml', lanOnly, credential, async (req, res) => {
		res.set('Content-Type', 'application/xml; charset=utf-8');
		res.set('Cache-Control', 'no-store');
		// Express routes HEAD to the GET handler; answer with headers only and
		// never build the document for it.
		if (req.method === 'HEAD') return res.end();
		const { groups, fresh } = await xmltv.collectWithState();
		// Never serve an empty, stale-only or partial feed as 200: Dispatcharr
		// replaces the whole source on refresh, so an incomplete feed would
		// remove valid listings.
		if (!fresh) return res.status(503).end();
		const now = clock();
		const current = groups.filter(group => group.programmes.some(programme => programme.start <= now && programme.end > now)).length;
		const required = Math.max(1, Math.ceil(groups.length * minCurrentRatio));
		if (!groups.some(group => group.programmes.length > 0) || current < required) {
			return res.status(503).end();
		}
		// One bounded drain wait per backpressure pause. A stalled client is
		// dropped after DRAIN_IDLE_MS instead of holding the export state.
		const waitDrain = () => new Promise(resolve => {
			let timer;
			const finish = value => {
				clearTimeout(timer);
				res.off('drain', onDrain);
				res.off('close', onClose);
				resolve(value);
			};
			const onDrain = () => finish(true);
			const onClose = () => finish(false);
			timer = setTimeout(() => finish(false), DRAIN_IDLE_MS);
			res.once('drain', onDrain);
			res.once('close', onClose);
		});
		for (const chunk of xmltv.serialize(groups)) {
			if (res.destroyed || res.writableEnded) return;
			if (!res.write(chunk) && !await waitDrain()) {
				res.destroy();
				return;
			}
		}
		if (!res.writableEnded) res.end();
	});
	app.all('/guide.xml', lanOnly, credential, (req, res) => res.set('Allow', 'GET, HEAD').sendStatus(405));
	return xmltv;
}
