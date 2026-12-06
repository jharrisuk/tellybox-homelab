// Read-only Dispatcharr adapter for the Tellybox assistant.
//
// The caller supplies the credential reader and the authenticated read. This
// module only asks for the four fixed, paginated routes, projects safe fields,
// and never returns a URL, key, password or token. Missing credentials fail
// closed with `{configured:false}`.

export const DISPATCHARR_ROUTES = Object.freeze({
	accounts: '/api/m3u/accounts/?page_size=200',
	channels: '/api/channels/channels/?page_size=200',
	streams: '/api/channels/streams/?page_size=200',
	epg: '/api/epg/epgdata/?page_size=200'
});

export const DISPATCHARR_TOOL_NAMES = Object.freeze([
	'accounts', 'channels', 'channel', 'streams', 'epg', 'health'
]);

const ROW_LIMIT = 200;

const unavailable = reason => ({ configured: true, available: false, reason });

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function text(value, max = 300) {
	return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function textOrNull(value, max = 300) {
	return text(value, max) || null;
}

function filterText(value) {
	if (typeof value === 'string') return value.trim().toLowerCase();
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return '';
}

function firstText(...values) {
	for (const value of values) {
		const result = text(value);
		if (result) return result;
	}
	return '';
}

function numeric(value) {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function integer(value) {
	const parsed = numeric(value);
	return parsed === null ? null : Math.trunc(parsed);
}

function boolean(value) {
	return typeof value === 'boolean' ? value : null;
}

function valueId(value) {
	if (typeof value === 'string' && value.trim()) return value.trim();
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	return null;
}

function firstDefined(...values) {
	return values.find(value => value !== undefined && value !== null);
}

function rowsOf(payload) {
	if (Array.isArray(payload)) return payload;
	if (!isObject(payload)) return null;
	for (const key of ['results', 'records', 'items', 'data', 'rows']) {
		if (Array.isArray(payload[key])) return payload[key];
	}
	return null;
}

function hasCredentials(config) {
	let value;
	try {
		value = typeof config === 'function' ? config() : config;
	} catch {
		return false;
	}
	if (!isObject(value)) return false;
	return Boolean(
		(typeof value.key === 'string' && value.key.trim())
		|| (typeof value.refresh === 'string' && value.refresh.trim())
	);
}

function errorReason(error) {
	const status = numeric(firstDefined(error?.status, error?.upstreamStatus));
	if (status === 401 || status === 403) return 'Dispatcharr did not accept the saved credentials.';
	if (status !== null) return 'Dispatcharr returned HTTP ' + Math.trunc(status) + '.';
	return 'Dispatcharr could not be read.';
}

function timeValue(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		const milliseconds = value < 1e12 ? value * 1000 : value;
		return new Date(milliseconds).toISOString();
	}
	if (typeof value === 'string' && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return null;
}

function dayRange(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		const milliseconds = value < 1e12 ? value * 1000 : value;
		const start = Math.floor(milliseconds / 86400000) * 86400000;
		return { start, end: start + 86400000 };
	}
	if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
		const start = Date.parse(value.trim() + 'T00:00:00Z');
		if (Number.isFinite(start)) return { start, end: start + 86400000 };
	}
	const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
	if (Number.isFinite(parsed)) {
		const start = Math.floor(parsed / 86400000) * 86400000;
		return { start, end: start + 86400000 };
	}
	return null;
}

function accountOf(raw) {
	const value = firstDefined(raw?.m3u_account, raw?.account_id, raw?.account);
	if (isObject(value)) return valueId(firstDefined(value.id, value.pk));
	return valueId(value);
}

function groupOf(raw) {
	const direct = firstDefined(raw?.group_title, raw?.channel_group_name, raw?.group);
	if (typeof direct === 'string' && direct.trim()) return direct.trim();
	const group = raw?.channel_group;
	if (isObject(group)) return text(firstDefined(group.name, group.title)) || valueId(firstDefined(group.id, group.pk));
	return valueId(firstDefined(direct, raw?.channel_group_id, group));
}

function channelGroupId(raw) {
	const group = raw?.channel_group;
	if (isObject(group)) return valueId(firstDefined(group.id, group.pk));
	return valueId(firstDefined(raw?.channel_group_id, group));
}

function channelBase(raw) {
	return {
		id: valueId(firstDefined(raw.id, raw.uuid)),
		number: numeric(firstDefined(raw.effective_channel_number, raw.channel_number)),
		name: firstText(raw.effective_name, raw.name),
		tvg_id: firstText(raw.effective_tvg_id, raw.tvg_id),
		epg_id: valueId(firstDefined(raw.effective_epg_data_id, raw.epg_data_id))
	};
}

function channelMatches(raw, needle) {
	if (!needle) return true;
	const base = channelBase(raw);
	return [base.id, base.epg_id]
		.some(value => value !== undefined && value !== null && String(value) === needle)
		|| [raw?.uuid, base.name, base.tvg_id]
			.some(value => value !== undefined && value !== null && String(value).toLowerCase().includes(needle));
}

function channelLinkCount(raw) {
	if (Array.isArray(raw?.streams)) return raw.streams.length;
	return integer(firstDefined(raw?.stream_count, raw?.streams_count)) ?? 0;
}

function channelRow(raw, streamsById) {
	const links = Array.isArray(raw?.streams) ? raw.streams.slice(0, ROW_LIMIT) : [];
	const accounts = [];
	for (const link of links) {
		const stream = isObject(link) ? link : streamsById?.get(String(link));
		const account = accountOf(stream);
		if (account !== null && !accounts.some(value => String(value) === String(account))) accounts.push(account);
	}
	return {
		...channelBase(raw),
		hidden: boolean(firstDefined(raw?.hidden_from_output, raw?.hidden)),
		links: links.length || channelLinkCount(raw),
		accounts
	};
}

function linkRow(stream, fallbackId, index) {
	return {
		order: index + 1,
		stream_id: valueId(firstDefined(stream?.id, stream?.stream_id, fallbackId)),
		account_id: accountOf(stream),
		name: text(stream?.name),
		tvg_id: textOrNull(stream?.tvg_id),
		stale: boolean(firstDefined(stream?.is_stale, stream?.stale))
	};
}

function streamRow(raw) {
	return {
		id: valueId(firstDefined(raw?.id, raw?.stream_id)),
		name: text(raw?.name),
		tvg_id: textOrNull(raw?.tvg_id),
		group: groupOf(raw),
		stale: boolean(firstDefined(raw?.is_stale, raw?.stale))
	};
}

function streamCounts(list) {
	const total = new Map();
	const stale = new Map();
	for (const raw of list) {
		if (!isObject(raw)) continue;
		const account = accountOf(raw);
		if (account === null) continue;
		const key = String(account);
		total.set(key, (total.get(key) || 0) + 1);
		if (boolean(firstDefined(raw.is_stale, raw.stale)) === true) stale.set(key, (stale.get(key) || 0) + 1);
	}
	return { total, stale };
}

function accountRow(raw, counts) {
	const id = valueId(raw?.id);
	const key = id === null ? '' : String(id);
	const supplied = integer(firstDefined(
		raw?.stream_count,
		raw?.streams_count,
		typeof raw?.streams === 'number' ? raw.streams : undefined
	));
	const suppliedStale = integer(firstDefined(
		raw?.stale_count,
		raw?.stale_streams,
		typeof raw?.stale === 'number' ? raw.stale : undefined
	));
	return {
		id,
		name: text(raw?.name),
		is_active: boolean(raw?.is_active),
		status: textOrNull(raw?.status, 40),
		max_streams: integer(raw?.max_streams),
		priority: integer(raw?.priority),
		streams: supplied ?? (counts ? counts.total.get(key) ?? 0 : null),
		stale: suppliedStale ?? (counts ? counts.stale.get(key) ?? 0 : null)
	};
}

function indexStreams(list) {
	const map = new Map();
	for (const raw of list) {
		if (!isObject(raw)) continue;
		const id = valueId(firstDefined(raw.id, raw.stream_id));
		if (id !== null) map.set(String(id), raw);
	}
	return map;
}

function groupNames(list) {
	const map = new Map();
	for (const raw of list) {
		if (!isObject(raw)) continue;
		const id = channelGroupId(raw);
		const name = text(firstDefined(raw.group_title, raw.channel_group_name, typeof raw.group === 'string' ? raw.group : undefined));
		if (id !== null && name) map.set(String(id), name);
	}
	return map;
}

function epgIndex(list) {
	const byId = new Map();
	const byTvg = new Map();
	for (const raw of list) {
		if (!isObject(raw)) continue;
		const id = valueId(raw.id);
		if (id !== null) byId.set(String(id), raw);
		const tvg = text(raw.tvg_id);
		if (tvg) byTvg.set(tvg, raw);
	}
	return { byId, byTvg };
}

function mappingFor(raw, index) {
	const base = channelBase(raw);
	const epg = (base.epg_id !== null && index.byId.get(String(base.epg_id)))
		|| (base.tvg_id && index.byTvg.get(base.tvg_id))
		|| null;
	const epgTvg = text(epg?.tvg_id);
	const mismatch = Boolean(base.tvg_id && epgTvg && base.tvg_id !== epgTvg);
	return {
		channel: base.id,
		tvg_id: base.tvg_id || epgTvg || null,
		epg_id: valueId(epg?.id) ?? base.epg_id,
		gap: !epg || mismatch,
		// /api/epg/epgdata/ is channel identity data. Programme times only
		// exist if a variant exposes them; otherwise this stays null rather
		// than pretending the guide has no gap.
		lastEnd: timeValue(firstDefined(epg?.last_end, epg?.lastEnd, epg?.end_time, epg?.end))
	};
}

function hasProgrammeTimes(list) {
	return list.some(raw => isObject(raw) && (raw.start_time || raw.start || raw.end_time || raw.end));
}

function programmeRows(channels, programmes, range) {
	const byTvg = new Map();
	const byId = new Map();
	for (const raw of programmes) {
		if (!isObject(raw)) continue;
		const start = timeValue(firstDefined(raw.start_time, raw.start));
		const end = timeValue(firstDefined(raw.end_time, raw.end));
		if (!start || !end) continue;
		const item = {
			start,
			end,
			startMs: Date.parse(start),
			endMs: Date.parse(end),
			tvg: text(raw.tvg_id),
			epgId: valueId(firstDefined(raw.epg_data_id, raw.epg_id))
		};
		if (!Number.isFinite(item.startMs) || !Number.isFinite(item.endMs) || item.endMs <= item.startMs) continue;
		if (item.tvg) {
			if (!byTvg.has(item.tvg)) byTvg.set(item.tvg, []);
			byTvg.get(item.tvg).push(item);
		}
		if (item.epgId !== null) {
			const key = String(item.epgId);
			if (!byId.has(key)) byId.set(key, []);
			byId.get(key).push(item);
		}
	}
	return channels.map(raw => {
		const base = channelBase(raw);
		const matches = [
			...(base.epg_id !== null ? byId.get(String(base.epg_id)) || [] : []),
			...(base.tvg_id ? byTvg.get(base.tvg_id) || [] : [])
		];
		const unique = [...new Map(matches.map(item => [item.start + item.end, item])).values()];
		const inRange = range ? unique.filter(item => item.endMs > range.start && item.startMs < range.end) : unique;
		inRange.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
		return {
			channel: base.id,
			tvg_id: base.tvg_id || null,
			epg_id: base.epg_id,
			gap: inRange.length === 0,
			lastEnd: inRange.length ? inRange[inRange.length - 1].end : null
		};
	});
}

function countEpgGaps(channels, epgList) {
	if (hasProgrammeTimes(epgList)) {
		return programmeRows(channels, epgList, null).filter(row => row.gap).length;
	}
	const index = epgIndex(epgList);
	const referenced = new Set();
	let gaps = 0;
	for (const raw of channels) {
		const mapping = mappingFor(raw, index);
		if (mapping.gap) gaps += 1;
		const epg = (mapping.epg_id !== null && index.byId.get(String(mapping.epg_id)))
			|| (mapping.tvg_id && index.byTvg.get(mapping.tvg_id))
			|| null;
		if (epg) referenced.add(String(epg.id));
	}
	const orphans = epgList.filter(raw => isObject(raw) && valueId(raw.id) !== null && !referenced.has(String(raw.id))).length;
	return gaps + orphans;
}

function paged(rows, page) {
	const requested = integer(page);
	const current = requested !== null && requested > 0 ? requested : 1;
	const start = (current - 1) * ROW_LIMIT;
	const visible = rows.slice(start, start + ROW_LIMIT);
	return { rows: visible, cursor: start + visible.length < rows.length ? current + 1 : null };
}

export function createDispatcharr({ config, query } = {}) {
	const configured = () => hasCredentials(config);

	async function read(route) {
		if (typeof query !== 'function') return { ok: false, reason: 'Dispatcharr reads are not available.' };
		try {
			return { ok: true, data: await query(route) };
		} catch (error) {
			return { ok: false, reason: errorReason(error) };
		}
	}

	async function readRows(route, label) {
		const result = await read(route);
		if (!result.ok) return { ok: false, reason: result.reason };
		const rows = rowsOf(result.data);
		if (!rows) return { ok: false, reason: 'Dispatcharr returned an unreadable ' + label + ' response.' };
		return { ok: true, rows };
	}

	async function accounts() {
		if (!configured()) return { configured: false };
		const accountRead = await readRows(DISPATCHARR_ROUTES.accounts, 'account');
		if (!accountRead.ok) return unavailable(accountRead.reason);
		const rawAccounts = accountRead.rows.filter(isObject).slice(0, ROW_LIMIT);
		const streamRead = await readRows(DISPATCHARR_ROUTES.streams, 'stream');
		const counts = streamRead.ok ? streamCounts(streamRead.rows.slice(0, ROW_LIMIT)) : null;
		return rawAccounts.map(raw => accountRow(raw, counts));
	}

	async function channels(args = {}) {
		if (!configured()) return { configured: false };
		const channelRead = await readRows(DISPATCHARR_ROUTES.channels, 'channel');
		if (!channelRead.ok) return unavailable(channelRead.reason);
		const rawRows = channelRead.rows.filter(isObject).slice(0, ROW_LIMIT);
		const group = filterText(args?.group);
		const needle = filterText(args?.q);
		const needsJoin = Boolean(group) || rawRows.some(raw => Array.isArray(raw.streams) && raw.streams.some(link => !isObject(link)));
		let streamsById = new Map();
		let groupNameById = new Map();
		if (needsJoin) {
			const streamRead = await readRows(DISPATCHARR_ROUTES.streams, 'stream');
			if (streamRead.ok) {
				streamsById = indexStreams(streamRead.rows);
				groupNameById = groupNames(streamRead.rows);
			}
		}
		const entries = rawRows.map(raw => {
			const id = channelGroupId(raw);
			const name = id !== null ? groupNameById.get(String(id)) : '';
			return {
				row: channelRow(raw, streamsById),
				group: String(name ? name : (groupOf(raw) ?? '')).toLowerCase(),
				groupId: id === null ? '' : String(id).toLowerCase()
			};
		});
		const filtered = entries.filter(({ row, group: rowGroup, groupId }) => {
			if (group && rowGroup !== group && groupId !== group) return false;
			if (!needle) return true;
			return [row.name, row.tvg_id, row.id, row.number]
				.some(value => value !== undefined && value !== null && String(value).toLowerCase().includes(needle));
		});
		return paged(filtered.map(entry => entry.row), args?.page);
	}

	async function channel(id) {
		if (!configured()) return { configured: false };
		const wanted = valueId(id);
		if (wanted === null) return unavailable('Enter a channel id.');
		const channelRead = await readRows(DISPATCHARR_ROUTES.channels, 'channel');
		if (!channelRead.ok) return unavailable(channelRead.reason);
		const raw = channelRead.rows.filter(isObject)
			.find(value => String(value.id) === String(wanted) || String(value.uuid) === String(wanted));
		if (!raw) return unavailable('Channel not found.');
		const links = Array.isArray(raw.streams) ? raw.streams.slice(0, ROW_LIMIT) : [];
		let streamsById = new Map();
		if (links.some(link => !isObject(link))) {
			const streamRead = await readRows(DISPATCHARR_ROUTES.streams, 'stream');
			if (streamRead.ok) streamsById = indexStreams(streamRead.rows);
		}
		return {
			...channelBase(raw),
			links: links.map((link, index) => linkRow(
				isObject(link) ? link : streamsById.get(String(link)),
				isObject(link) ? valueId(link.id) : valueId(link),
				index
			))
		};
	}

	async function streams(args = {}) {
		if (!configured()) return { configured: false };
		const streamRead = await readRows(DISPATCHARR_ROUTES.streams, 'stream');
		if (!streamRead.ok) return unavailable(streamRead.reason);
		const rawRows = streamRead.rows.filter(isObject).slice(0, ROW_LIMIT);
		const account = valueId(args?.account);
		const stale = typeof args?.stale === 'boolean' ? args.stale : null;
		const needle = filterText(args?.q);
		const entries = rawRows.map(raw => ({ raw, row: streamRow(raw) }));
		const filtered = entries.filter(({ raw, row }) => {
			if (account !== null && String(accountOf(raw)) !== String(account)) return false;
			if (stale !== null && row.stale !== stale) return false;
			if (!needle) return true;
			return [row.name, row.tvg_id, row.id, row.group]
				.some(value => value !== undefined && value !== null && String(value).toLowerCase().includes(needle));
		});
		return paged(filtered.map(entry => entry.row), args?.page);
	}

	async function epg(args = {}) {
		if (!configured()) return { configured: false };
		const [channelRead, epgRead] = await Promise.all([
			readRows(DISPATCHARR_ROUTES.channels, 'channel'),
			readRows(DISPATCHARR_ROUTES.epg, 'guide')
		]);
		if (!channelRead.ok) return unavailable(channelRead.reason);
		if (!epgRead.ok) return unavailable(epgRead.reason);
		const needle = filterText(args?.channel);
		const channels = channelRead.rows.filter(isObject)
			.filter(raw => channelMatches(raw, needle))
			.slice(0, ROW_LIMIT);
		const epgList = epgRead.rows.filter(isObject).slice(0, ROW_LIMIT);
		const range = dayRange(args?.date);
		const rows = hasProgrammeTimes(epgList)
			? programmeRows(channels, epgList, range)
			: (() => {
				const index = epgIndex(epgList);
				return channels.map(raw => mappingFor(raw, index));
			})();
		return paged(rows, args?.page);
	}

	async function health() {
		if (!configured()) return { configured: false };
		const [accountRead, channelRead, streamRead, epgRead] = await Promise.all([
			readRows(DISPATCHARR_ROUTES.accounts, 'account'),
			readRows(DISPATCHARR_ROUTES.channels, 'channel'),
			readRows(DISPATCHARR_ROUTES.streams, 'stream'),
			readRows(DISPATCHARR_ROUTES.epg, 'guide')
		]);
		// Channel enumeration is the minimum useful health read. The other three
		// sections are independent: a slow or oversized route marks only that
		// section unavailable instead of discarding the whole summary.
		if (!channelRead.ok) return unavailable(channelRead.reason);
		const rawChannels = channelRead.rows.filter(isObject).slice(0, ROW_LIMIT);
		const rawStreams = streamRead.ok ? streamRead.rows.filter(isObject).slice(0, ROW_LIMIT) : [];
		const rawEpg = epgRead.ok ? epgRead.rows.filter(isObject).slice(0, ROW_LIMIT) : [];
		const counts = streamRead.ok ? streamCounts(rawStreams) : null;
		const summary = {
			accounts: accountRead.ok
				? accountRead.rows.filter(isObject).slice(0, ROW_LIMIT).map(raw => accountRow(raw, counts))
				: null,
			zeroLinkChannels: rawChannels.filter(raw => channelLinkCount(raw) === 0).length,
			staleStreams: streamRead.ok
				? rawStreams.filter(raw => boolean(firstDefined(raw.is_stale, raw.stale)) === true).length
				: null,
			epgGaps: epgRead.ok ? countEpgGaps(rawChannels, rawEpg) : null
		};
		const missing = [];
		if (!accountRead.ok) missing.push('accounts');
		if (!streamRead.ok) missing.push('streams');
		if (!epgRead.ok) missing.push('epg');
		if (missing.length) summary.unavailable = missing;
		return summary;
	}

	return { accounts, channels, channel, streams, epg, health, names: DISPATCHARR_TOOL_NAMES };
}
