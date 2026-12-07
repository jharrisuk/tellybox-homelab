import { readFileSync } from 'node:fs';

/**
 * Display-only visibility rules for channel groups.
 *
 * Two kinds of rule are supported, both applied only by the display builders
 * (guide, live guide, home live rows and channel search). Playback, recordings,
 * catch-up and artwork never use these rules, so a direct channel id and an
 * existing link keep working even when the channel is hidden.
 *
 *  - `guide.scheduledGroups` (for example Saturday-only 3PM Football) hides a
 *    group on the weekdays it is not scheduled. Missing or malformed
 *    configuration fails open: no group is hidden.
 *  - `guide.eventGroups` (for example `PPV`) hides a channel unless it has a
 *    programme covering now, within a short lookahead, or recently ended inside
 *    a grace window. This rule fails closed: when the EPG is unavailable or the
 *    channel has no programmes, the channel is hidden. An empty event group
 *    therefore disappears from the guide's group list.
 *
 * Day numbers follow `Date#getDay`: 0 is Sunday and 6 is Saturday.
 */
export const DEFAULT_SCHEDULE = Object.freeze({ '3PM Football': Object.freeze([6]) });
export const DEFAULT_TIME_ZONE = 'Europe/London';
export const DEFAULT_EVENT_LOOKAHEAD_MINUTES = 30;
export const DEFAULT_EVENT_GRACE_MINUTES = 10;

const WEEKDAYS = new Map([['sun', 0], ['mon', 1], ['tue', 2], ['wed', 3], ['thu', 4], ['fri', 5], ['sat', 6]]);
const noSchedule = () => new Map();

/** The weekday (0 = Sunday) in the requested IANA time zone. */
export function weekdayIn(timeZone = DEFAULT_TIME_ZONE, now = Date.now()) {
	const label = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short' }).format(new Date(now));
	const value = WEEKDAYS.get(String(label).slice(0, 3).toLowerCase());
	if (value === undefined) throw new Error(`Unsupported weekday: ${label}`);
	return value;
}

// Group names arrive both raw from the playlist ("UK | 3PM Football") and
// already normalised by channelGroupName ("3PM Football"). Compare the same
// display name the guide uses.
export function groupKey(value) {
	const text = value && typeof value === 'object' ? value.Group ?? value.group ?? value.name : value;
	return String(text ?? '').replace(/^UK\b\s*[|:\-]?\s*/i, '').trim().toLowerCase();
}

function validDays(value) {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter(day => Number.isInteger(day) && day >= 0 && day <= 6))];
}

function scheduleMap(value) {
	if (value instanceof Map) value = Object.fromEntries(value);
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const entries = [];
	for (const [group, days] of Object.entries(value)) {
		const key = groupKey(group);
		const valid = validDays(days);
		if (key && valid.length) entries.push([key, valid]);
	}
	return entries.length ? new Map(entries) : null;
}

function positiveMinutes(value, fallback) {
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function eventGroupMap(value) {
	if (value instanceof Map) value = Object.fromEntries(value);
	if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map();
	const entries = [];
	for (const [group, rule] of Object.entries(value)) {
		const key = groupKey(group);
		if (!key) continue;
		const source = rule && typeof rule === 'object' && !Array.isArray(rule) ? rule : {};
		entries.push([key, {
			lookaheadMinutes: positiveMinutes(source.lookaheadMinutes, DEFAULT_EVENT_LOOKAHEAD_MINUTES),
			graceMinutes: positiveMinutes(source.graceMinutes, DEFAULT_EVENT_GRACE_MINUTES)
		}]);
	}
	return new Map(entries);
}

function readConfiguration(configPath) {
	if (!configPath) return { missing: true };
	let text;
	try { text = readFileSync(configPath, 'utf8'); }
	catch (error) { return { missing: error?.code === 'ENOENT' }; }
	if (!text.trim()) return { missing: true };
	try {
		const config = JSON.parse(text);
		return { config: config && typeof config === 'object' && !Array.isArray(config) ? config : null };
	} catch { return { config: null }; }
}

/**
 * Read `guide.scheduledGroups` from the installation configuration.
 *
 * Absent configuration or an absent override means the default schedule. Any
 * unreadable or malformed override fails open: no group is hidden. A missing
 * file is the normal flat-layout case, so it keeps the default instead.
 */
export function loadSchedule(configPath = '') {
	if (!configPath) return scheduleMap(DEFAULT_SCHEDULE);
	const { missing, config } = readConfiguration(configPath);
	if (missing && !config) return scheduleMap(DEFAULT_SCHEDULE);
	if (!config) return noSchedule();
	if (!Object.prototype.hasOwnProperty.call(config, 'guide')) return scheduleMap(DEFAULT_SCHEDULE);
	const guide = config.guide;
	if (!guide || typeof guide !== 'object' || Array.isArray(guide)) return noSchedule();
	if (!Object.prototype.hasOwnProperty.call(guide, 'scheduledGroups')) return scheduleMap(DEFAULT_SCHEDULE);
	return scheduleMap(guide.scheduledGroups) || noSchedule();
}

/**
 * Read `guide.eventGroups` from the installation configuration.
 *
 * Absent, missing or malformed configuration means no event groups: nothing is
 * hidden and the flat/default layouts keep their existing behaviour. Each group
 * carries an optional `lookaheadMinutes` (default 30) and `graceMinutes`
 * (default 10).
 */
export function loadEventGroups(configPath = '') {
	if (!configPath) return new Map();
	const { config } = readConfiguration(configPath);
	if (!config) return new Map();
	const guide = config.guide;
	if (!guide || typeof guide !== 'object' || Array.isArray(guide)) return new Map();
	if (!Object.prototype.hasOwnProperty.call(guide, 'eventGroups')) return new Map();
	return eventGroupMap(guide.eventGroups);
}

/** Whether a group is displayable now. Unknown groups and errors stay visible. */
export function visibleNow(group, { timeZone = DEFAULT_TIME_ZONE, now = Date.now(), schedule = DEFAULT_SCHEDULE } = {}) {
	try {
		const key = groupKey(group);
		if (!key) return true;
		const entries = scheduleMap(schedule);
		const days = entries?.get(key);
		if (!days || !days.length) return true;
		return days.includes(weekdayIn(timeZone, now));
	} catch { return true; }
}

/**
 * A per-request visibility decision. The configuration is read once, the
 * weekday is resolved once and the event clock is read once, then reused for
 * every channel in that request.
 *
 * `epgAvailable` is the guide's own health flag. `false` fails every event
 * group closed; `undefined` trusts each channel's programme list.
 */
export function createGroupVisibility({ configPath = '', timeZone = DEFAULT_TIME_ZONE, now = Date.now, epgAvailable } = {}) {
	let schedule, eventGroups, time, weekday;
	const warned = new Set();
	const clock = () => {
		if (time === undefined) time = typeof now === 'function' ? Number(now()) : Number(now);
		return time;
	};
	const loadScheduleOnce = () => {
		if (schedule === undefined) schedule = loadSchedule(configPath);
		return schedule;
	};
	const loadEventGroupsOnce = () => {
		if (eventGroups === undefined) eventGroups = loadEventGroups(configPath);
		return eventGroups;
	};
	const day = () => {
		if (weekday === undefined) weekday = weekdayIn(timeZone, clock());
		return weekday;
	};
	// A hidden event channel logs once per request, not once per channel, so a
	// misconfigured group is diagnosable without flooding the journal.
	const warn = reason => {
		if (warned.has(reason)) return;
		warned.add(reason);
		try { console.warn(`[event-visibility] ${reason}`); } catch { /* logging is advisory */ }
	};
	const eventVisible = (key, channel) => {
		if (epgAvailable === false) {
			warn(`${key} hidden: guide unavailable`);
			return false;
		}
		const programmes = Array.isArray(channel?.programmes) ? channel.programmes : null;
		if (!programmes || !programmes.length) {
			warn(`${key} hidden: no programmes`);
			return false;
		}
		const rule = loadEventGroupsOnce().get(key);
		if (!rule) return true;
		const start = clock();
		const horizon = start + rule.lookaheadMinutes * 60000;
		const floor = start - rule.graceMinutes * 60000;
		const on = programmes.some(programme => {
			const from = Date.parse(programme?.StartDate ?? programme?.start);
			const to = Date.parse(programme?.EndDate ?? programme?.end);
			return Number.isFinite(from) && Number.isFinite(to) && from <= horizon && to > floor;
		});
		if (!on) warn(`${key} hidden: between programmes`);
		return on;
	};
	return {
		get now() { return clock(); },
		get weekday() { return day(); },
		isEventGroup(value) {
			const key = groupKey(value);
			return Boolean(key && loadEventGroupsOnce().has(key));
		},
		visible(value) {
			const key = groupKey(value);
			if (!key) return true;
			let eventGroup = false;
			try { eventGroup = loadEventGroupsOnce().has(key); } catch { eventGroup = false; }
			if (eventGroup) {
				// A bare group name cannot prove a live programme, so it fails closed.
				if (!value || typeof value !== 'object') return false;
				try { return eventVisible(key, value); } catch { return false; }
			}
			try {
				const days = loadScheduleOnce().get(key);
				if (!days || !days.length) return true;
				return days.includes(day());
			} catch { return true; }
		}
	};
}

/** Filter a raw channel list, preserving non-matching channels untouched. */
export function filterChannels(channels, visibility) {
	if (!Array.isArray(channels)) return channels;
	return channels.filter(channel => visibility.visible(channel));
}

/**
 * Filter a guide response. The group list is rebuilt from the visible channels
 * when the response does not already carry one; an existing list is filtered.
 * An event group with no live channel is dropped even when the response names
 * it explicitly, so the guide never offers an empty PPV group.
 */
export function filterGuide(guide, visibility) {
	if (!guide || typeof guide !== 'object' || !Array.isArray(guide.channels)) return guide;
	const channels = filterChannels(guide.channels, visibility);
	const result = { ...guide, channels };
	const visibleKeys = new Set(channels.map(channel => groupKey(channel)).filter(Boolean));
	if (Array.isArray(guide.groups)) {
		result.groups = guide.groups.filter(group => {
			const name = typeof group === 'object' ? group?.Group ?? group?.group ?? group?.name ?? '' : group;
			const key = groupKey(name);
			if (visibility.isEventGroup?.(name)) return visibleKeys.has(key);
			return visibility.visible(name);
		});
	} else {
		const groups = [...new Set(channels.map(channel => channel?.Group).filter(Boolean))];
		if (groups.length) result.groups = groups;
	}
	if (Number.isFinite(Number(guide.current))) {
		const now = Number(visibility.now) || Date.now();
		result.current = channels.filter(channel => (Array.isArray(channel.programmes) ? channel.programmes : []).some(programme => {
			const start = Date.parse(programme?.StartDate), end = Date.parse(programme?.EndDate);
			return Number.isFinite(start) && Number.isFinite(end) && start <= now && end > now;
		})).length;
	}
	return result;
}

/** Filter live channel cards from a Home feed, leaving VOD rows untouched. */
export function filterScheduledHomeFeed(feed, visibility) {
	if (!feed || typeof feed !== 'object') return feed;
	const scheduled = item => item && typeof item === 'object'
		&& (item.Type === 'TvChannel' || /^dispatch-live-/i.test(String(item.Id || '')));
	// Pass the whole item: a scheduled group checks its Group, an event group
	// also needs the card's programmes to prove something is on.
	const keep = item => !scheduled(item) || visibility.visible(item);
	const items = value => Array.isArray(value) ? value.filter(keep) : value;
	const rows = Array.isArray(feed.rows)
		? feed.rows.map(row => ({ ...row, items: items(row.items) })).filter(row => !Array.isArray(row.items) || row.items.length)
		: feed.rows;
	return { ...feed, ...(rows === undefined ? {} : { rows }), ...(Array.isArray(feed.featured) ? { featured: items(feed.featured) } : {}) };
}
