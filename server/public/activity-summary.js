/* Shared Activity overview used by the Activity page and the Settings
 * Watching panel. Keeping one renderer means the same snapshot produces the
 * same five metrics, badges and watching list in both places.
 *
 * Identity and connection are deliberately separate: a known account stays an
 * account even when it arrives over the home LAN, and an IP address never
 * guesses a person.
 */
(function (root) {
	'use strict';

	var DEVICE_FALLBACK = { key: 'unknown', label: 'Unknown device', detail: 'No browser or device name was recorded.' };

	function element(tag, text, className) {
		var node = root.document.createElement(tag);
		if (text !== undefined && text !== null) node.textContent = String(text);
		if (className) node.className = className;
		return node;
	}
	function setAttr(node, name, value) {
		if (value === undefined || value === null) return;
		if (typeof node.setAttribute === 'function') node.setAttribute(name, String(value));
		else node[name] = String(value);
	}
	function finiteNumber(value) {
		var number = Number(value);
		return Number.isFinite(number) ? number : 0;
	}
	function formatDuration(seconds) {
		var total = Math.max(0, Math.floor(finiteNumber(seconds)));
		var hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60, rest = total % 60;
		return hours ? hours + ':' + String(minutes).padStart(2, '0') + ':' + String(rest).padStart(2, '0')
			: minutes + ':' + String(rest).padStart(2, '0');
	}
	function formatMinutes(minutes) {
		var total = Math.max(0, Math.floor(finiteNumber(minutes)));
		var hours = Math.floor(total / 60), rest = total % 60;
		if (!hours) return rest + 'm';
		return rest ? hours + 'h ' + rest + 'm' : hours + 'h';
	}
	function relativeTime(at, now) {
		var time = Number(at);
		if (!Number.isFinite(time)) return '';
		var seconds = Math.max(0, Math.round(((Number(now) || Date.now()) - time) / 1000));
		if (seconds < 10) return 'just now';
		if (seconds < 60) return seconds + 's ago';
		if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
		if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
		return Math.floor(seconds / 86400) + 'd ago';
	}
	function formatTime(at) {
		var time = Number(at);
		if (!Number.isFinite(time)) return 'Time not recorded';
		return new Date(time).toLocaleString();
	}
	// Newest first by a real timestamp. Missing/invalid timestamps sort last,
	// equal timestamps keep their source order, and the input is never mutated.
	function newestFirst(entries, at) {
		return (Array.isArray(entries) ? entries : []).map(function (entry, index) {
			return { entry: entry, index: index };
		}).sort(function (left, right) {
			var a = Number(at(left.entry)), b = Number(at(right.entry));
			var validA = Number.isFinite(a) && a > 0, validB = Number.isFinite(b) && b > 0;
			if (validA && validB) return b - a || left.index - right.index;
			if (validA !== validB) return validA ? -1 : 1;
			return left.index - right.index;
		}).map(function (item) { return item.entry; });
	}

	function browserAgent(text) {
		return /mozilla|chrome|chromium|safari|firefox|edg\//.test(text);
	}

	function deviceOf(entry) {
		// A read-only summary supplies a coarse label and no raw agent at all.
		var coarse = String((entry && entry.deviceLabel) || '').trim();
		if (coarse) {
			var coarseKeys = {
				'Android TV': 'tv', 'Apple TV': 'tv', 'Fire TV': 'tv', 'Smart TV': 'tv',
				'Android app': 'android', 'Android browser': 'android', 'iPhone': 'iphone', 'iPad': 'iphone',
				'Windows desktop': 'desktop', 'Mac desktop': 'desktop', 'Linux desktop': 'desktop', 'Desktop web': 'desktop'
			};
			if (coarseKeys[coarse]) return { key: coarseKeys[coarse], label: coarse, detail: coarse };
			return DEVICE_FALLBACK;
		}
		var raw = String((entry && (entry.browser || entry.userAgent)) || '').trim();
		var client = String((entry && entry.client) || '').trim().toLowerCase();
		// A validated client enum from the request wins. A friendly device name
		// is never used here, because a name such as "Kitchen TV" may belong to
		// a phone or a tablet.
		if (client === 'android-tv') return { key: 'tv', label: 'Android TV', detail: raw || 'Tellybox Android TV app' };
		if (client === 'android-phone') return { key: 'android', label: 'Android app', detail: raw || 'Tellybox Android app' };
		if (!raw) return DEVICE_FALLBACK;
		var text = raw.toLowerCase();
		// TV user agents often also contain "Android" or "Linux", so classify
		// television surfaces first. BeyondTV is a legacy TV client.
		if (/beyond\s*tv|smart-?tv|smarttv|hbbtv|tizen|web0s|webos|googletv|android ?tv|androidtv|appletv|apple ?tv|fire ?tv|firetv|crkey|bravia|roku|netcast|viera|opera ?tv|philips ?tv/.test(text)) {
			var tvLabel = /appletv|apple ?tv/.test(text) ? 'Apple TV' : /fire ?tv|firetv/.test(text) ? 'Fire TV' : 'TV';
			return { key: 'tv', label: tvLabel, detail: raw };
		}
		if (/iphone|ipod/.test(text)) return { key: 'iphone', label: 'iPhone', detail: raw };
		if (/ipad/.test(text)) return { key: 'iphone', label: 'iPad', detail: raw };
		if (/android/.test(text)) {
			// A web client on Android is a browser, never the app, even when its
			// user agent looks like a native Dalvik client. A missing/unknown
			// client still uses the agent shape.
			var isBrowser = client === 'web' || browserAgent(text);
			return isBrowser
				? { key: 'android', label: 'Android browser', detail: raw }
				: { key: 'android', label: 'Android app', detail: raw };
		}
		if (/windows nt|macintosh|mac os x|x11|cros|linux/.test(text)) return { key: 'desktop', label: 'Desktop web', detail: raw };
		return { key: 'unknown', label: 'Unknown device', detail: raw };
	}

	function identityOf(entry) {
		var value = entry || {};
		// The sanitized read-only view marks anonymous labels explicitly so a
		// fallback such as "Local access" is never shown as an account.
		if (value.viewerKind === 'local') return { kind: 'local', label: 'Local access', text: 'Local access' };
		if (value.viewerKind === 'unknown') return { kind: 'unknown', label: 'Unknown viewer', text: 'Unknown viewer' };
		if (value.personName) return { kind: 'account', label: value.personName, text: 'Account: ' + value.personName };
		if (value.home || value.local) return { kind: 'local', label: 'Local access', text: 'Local access' };
		if (value.email) return { kind: 'account', label: value.email, text: 'Account: ' + value.email };
		if (value.deviceName) return { kind: 'device', label: value.deviceName, text: 'Device: ' + value.deviceName };
		return { kind: 'unknown', label: 'Unknown viewer', text: 'Unknown viewer' };
	}

	function accessOf(entry) {
		var local = Boolean(entry && (entry.local || entry.home));
		return local ? { kind: 'local', label: 'Local', detail: 'Request arrived on the home network.' }
			: { kind: 'remote', label: 'Remote', detail: 'Request arrived from outside the home network.' };
	}

	function routeOf(entry) {
		var route = entry && entry.mediaRoute;
		if (route === 'local') return { kind: 'lan', label: 'LAN direct', detail: 'Video travelled over the home network, not the relay.' };
		if (route === 'relay') return { kind: 'relay', label: 'Internet relay', detail: 'Video travelled through the relay.' };
		if (route === 'remote') return { kind: 'remote', label: 'Internet direct', detail: 'Video came straight from the origin over the internet.' };
		return null;
	}

	function badge(text, className, detail) {
		var node = element('span', text, 'activity-badge ' + className);
		if (detail) node.title = detail;
		setAttr(node, 'aria-label', detail ? text + '. ' + detail : text);
		return node;
	}

	function identityBadge(entry) {
		var info = identityOf(entry);
		// No IP is ever turned into a person; unknown stays unknown.
		return badge(info.text, 'identity-' + info.kind, info.kind === 'account'
			? 'Signed-in account identity'
			: info.kind === 'local' ? 'Local access without an account identity'
				: info.kind === 'device' ? 'Device name only; no account identity' : 'No account or device identity was recorded');
	}

	function accessBadge(entry) {
		var info = accessOf(entry);
		return badge(info.label, 'access-' + info.kind, info.detail);
	}

	function deviceBadge(entry) {
		var info = deviceOf(entry);
		var host = element('span', undefined, 'device-badge');
		var icon = element('span', undefined, 'device-icon is-' + info.key);
		setAttr(icon, 'aria-hidden', 'true');
		host.append(icon, element('span', info.label, 'device-label'));
		var detail = info.detail === info.label ? info.label : info.label + ' - ' + info.detail.slice(0, 180);
		host.title = detail;
		setAttr(host, 'aria-label', 'Device: ' + detail);
		return host;
	}

	const STATUS = { playing: 'Playing', paused: 'Paused', buffering: 'Buffering', ended: 'Ended', failed: 'Failed', requested: 'Starting', downloading: 'Downloading', inactive: 'Inactive' };
	function statusBadge(state) {
		var key = String(state || '').toLowerCase() || 'unknown';
		return badge(STATUS[key] || key.replace(/_/g, ' '), 'status-' + (STATUS[key] ? key : 'unknown'));
	}

	function metricList(snapshot) {
		var stats = (snapshot && snapshot.stats) || {};
		var bandwidth = snapshot && snapshot.bandwidth;
		var list = [
			{ key: 'active', value: finiteNumber(stats.active), label: 'Watching now', short: 'Watching now', detail: 'Playback seen in the last two minutes.' },
			{ key: 'plays', value: finiteNumber(stats.plays), label: 'Play requests - 24h', short: 'Plays 24h', detail: 'One per playback session, never per relay hop.' },
			{ key: 'remoteIps', value: finiteNumber(stats.remoteIps), label: 'Remote IPs - 24h', short: 'Remote IPs 24h', detail: 'Connections, not people. A household or mobile network can share one address.' },
			{ key: 'failed', value: finiteNumber(stats.failed), label: 'Failed / limited logins - 24h', short: 'Failed logins 24h', detail: 'Failed or rate-limited sign-in attempts.' }
		];
		if (bandwidth) {
			list.push({ key: 'upload', value: finiteNumber(bandwidth.measuredMbps) + ' Mbps', label: 'Remote upload - 10s average', short: 'Remote upload',
				detail: (bandwidth.mbps ? finiteNumber(bandwidth.mbps) + ' Mbps cap' : 'Uncapped') + ' - '
					+ finiteNumber(bandwidth.activeTransfers) + ' transferring now. Home/LAN direct playback does not use it.' });
		} else {
			list.push({ key: 'upload', value: '-', label: 'Remote upload', short: 'Remote upload', detail: 'Remote upload measurement is unavailable.' });
		}
		return list;
	}

	function renderMetrics(container, snapshot) {
		if (!container) return;
		container.replaceChildren();
		for (var metric of metricList(snapshot)) {
			var card = element('div', undefined, 'activity-stat');
			card.append(element('strong', metric.value, 'activity-stat-value'), element('span', metric.label, 'activity-stat-label'));
			if (metric.detail) card.append(element('span', metric.detail, 'activity-stat-detail'));
			card.title = metric.label + '. ' + (metric.detail || '');
			setAttr(card, 'aria-label', metric.label + ': ' + metric.value + (metric.detail ? '. ' + metric.detail : ''));
			container.append(card);
		}
	}

	/* The Activity tab uses one compact row of pills. The Values, order and
	 * sentences are the same five metrics as the Settings cards; only the DOM
	 * shape and the short labels differ, so the reference detail lives in
	 * title/aria-label and "About this page" rather than a visible paragraph. */
	function compactMetricDetail(metric, snapshot) {
		if (metric && metric.key === 'upload' && snapshot && snapshot.bandwidth) {
			return '10-second average against the cap. ' + metric.detail;
		}
		return (metric && metric.detail) || '';
	}

	function renderMetricsCompact(container, snapshot) {
		if (!container) return;
		container.replaceChildren();
		for (var metric of metricList(snapshot)) {
			var detail = compactMetricDetail(metric, snapshot);
			var label = metric.short || metric.label;
			var pill = element('div', undefined, 'act-stat');
			setAttr(pill, 'role', 'listitem');
			pill.append(element('span', metric.value, 'act-stat-value'), element('span', label, 'act-stat-label'));
			pill.title = label + '. ' + detail;
			setAttr(pill, 'aria-label', label + ': ' + metric.value + (detail ? '. ' + detail : ''));
			container.append(pill);
		}
	}

	function detailBlock(title, lines) {
		var details = element('details', undefined, 'activity-details');
		details.append(element('summary', title));
		var list = element('dl', undefined, 'activity-detail-list');
		for (var line of lines) {
			if (!line || line.value === undefined || line.value === null || line.value === '') continue;
			list.append(element('dt', line.label), element('dd', line.value));
		}
		details.append(list);
		if (!list.children.length) details.append(element('p', 'No further diagnostics were recorded.', 'activity-empty'));
		return details;
	}

	function elapsedLine(entry) {
		var wrap = element('div', undefined, 'activity-elapsed');
		var position = Number(entry.position);
		var duration = Number(entry.duration);
		if (Number.isFinite(position) && position > 0) {
			var percent = Number.isFinite(duration) && duration > 0 ? Math.min(100, Math.round(position / duration * 100)) : null;
			wrap.append(element('span', percent === null ? 'At ' + formatDuration(position)
				: 'Watched ' + formatDuration(position) + ' of ' + formatDuration(duration) + ' (' + percent + '%)', 'activity-elapsed-text'));
			if (percent !== null) {
				var bar = element('span', undefined, 'activity-progress');
				setAttr(bar, 'role', 'progressbar');
				setAttr(bar, 'aria-valuemin', 0);
				setAttr(bar, 'aria-valuemax', 100);
				setAttr(bar, 'aria-valuenow', percent);
				var fill = element('span', undefined, 'activity-progress-fill');
				if (fill.style) fill.style.width = percent + '%';
				bar.append(fill);
				wrap.append(bar);
			}
		}
		if (Number.isFinite(Number(entry.updated))) wrap.append(element('span', 'Updated ' + relativeTime(entry.updated), 'activity-heartbeat'));
		return wrap.children.length ? wrap : null;
	}

	function playbackDiagnostics(entry) {
		var route = routeOf(entry);
		return [
			{ label: 'IP address', value: entry.ip },
			{ label: 'IP source', value: entry.ipSource },
			{ label: 'Media address', value: entry.mediaIp },
			{ label: 'Media route', value: route ? route.label + ' - ' + route.detail : '' },
			{ label: 'Playback method', value: entry.method },
			{ label: 'Conversion reason', value: entry.conversionReason },
			{ label: 'Codecs', value: [entry.videoCodec, entry.audioCodec, entry.resolution].filter(Boolean).join(' - ') },
			{ label: 'Quality', value: entry.qualityMbps ? finiteNumber(entry.qualityMbps) + ' Mbps ceiling; source ' + (entry.sourceMbps || 'unknown') + ' Mbps' : '' },
			{ label: 'Remote transfer', value: entry.remoteMbps !== undefined ? finiteNumber(entry.remoteMbps) + ' Mbps (10-second average)' : '' },
			{ label: 'Local fallback', value: entry.localFallback },
			{ label: 'Last update', value: Number.isFinite(Number(entry.updated)) ? formatTime(entry.updated) + ' (' + relativeTime(entry.updated) + ')' : '' },
			{ label: 'Client', value: entry.client },
			{ label: 'Device name', value: entry.deviceName },
			{ label: 'Browser', value: entry.browser }
		];
	}

	function watchingCard(entry) {
		var card = element('article', undefined, 'activity-entry watching-entry');
		var main = element('div', undefined, 'activity-entry-main');
		var meta = element('div', undefined, 'activity-meta');
		meta.append(identityBadge(entry), accessBadge(entry));
		var route = routeOf(entry);
		if (route) meta.append(badge(route.label, 'route-' + route.kind, route.detail));
		meta.append(deviceBadge(entry), statusBadge(entry.state));
		main.append(element('strong', entry.title || 'Unknown title', 'activity-entry-title'), meta);
		var elapsed = elapsedLine(entry);
		if (elapsed) main.append(elapsed);
		card.append(main, detailBlock('Playback details', playbackDiagnostics(entry)));
		return card;
	}

	function renderWatching(container, snapshot, options) {
		if (!container) return 0;
		var entries = ((snapshot && snapshot.active) || []).filter(function (entry) { return entry && entry.purpose !== 'download'; });
		container.replaceChildren();
		if (!entries.length) {
			container.append(element('p', (options && options.empty) || 'No one is watching right now.', 'activity-empty'));
			return 0;
		}
		for (var entry of entries) container.append(watchingCard(entry));
		return entries.length;
	}

	/* ------------------------------------------------------------------
	 * Connections timeline (release 131)
	 *
	 * One playback session is one row. The server can fold a connection's
	 * records when GET /api/activity is called with group=sessions; those rows
	 * carry a sessionId. An older server returns the raw feed, so the client
	 * groups it by identity | device | title and splits a group when two
	 * events are more than six hours apart. The Logs tab always uses the raw
	 * feed; this derivation never changes it.
	 * ------------------------------------------------------------------ */
	var SESSION_GAP_MS = 6 * 60 * 60 * 1000;
	var SESSION_EVENT_TYPES = ['playback', 'watch_started'];
	var SESSION_STATE_LABELS = { requested: 'Starting', playing: 'Playing', paused: 'Paused', buffering: 'Buffering', ended: 'Ended', failed: 'Failed', downloading: 'Downloading', inactive: 'Inactive' };
	var ROUTE_SHORT = { lan: 'LAN', relay: 'Relay', remote: 'Direct' };

	function clockTime(at) {
		var time = Number(at);
		if (!Number.isFinite(time) || time <= 0) return '';
		return new Date(time).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
	}
	function fullTime(at) {
		var time = Number(at);
		if (!Number.isFinite(time) || time <= 0) return '';
		return new Date(time).toLocaleString('en-GB', { timeZone: 'Europe/London',
			day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
	}
	// The same UK day boundary the Logs date filter uses.
	function ukDayKey(at) {
		var time = Number(at);
		if (!Number.isFinite(time) || time <= 0) return '';
		try {
			return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(time));
		} catch {
			var date = new Date(time);
			return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
		}
	}
	function weekdayDate(key) {
		var date = new Date(String(key) + 'T12:00:00Z');
		if (!Number.isFinite(date.getTime())) return String(key || 'Earlier');
		var text = date.toLocaleDateString('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
		// Some ICU builds insert a comma after the weekday; the design copy is
		// "Saturday 5 December 2026".
		return text.replace(/,/g, '').replace(/\s+/g, ' ').trim();
	}
	function dayLabelFor(key, now) {
		var at = Number(now) || Date.now();
		if (key === ukDayKey(at)) return 'Today';
		if (key === ukDayKey(at - 86400000)) return 'Yesterday';
		return weekdayDate(key);
	}

	// Identity is never derived from an IP. Unknown stays unknown, and local
	// access without an account is its own bucket rather than a person.
	function sessionIdentityKey(entry) {
		var value = entry || {};
		if (value.personName) return 'person:' + value.personName;
		if (value.email) return 'email:' + value.email;
		return 'kind:' + String(value.viewerKind || (value.local || value.home ? 'local' : 'unknown'));
	}
	function sessionBaseKey(entry) {
		return sessionIdentityKey(entry) + '|' + deviceOf(entry).label + '|' + String((entry && entry.title) || '');
	}
	function sessionEventList(snapshot) {
		var recent = Array.isArray(snapshot && snapshot.recent) ? snapshot.recent : [];
		return recent.filter(function (entry) {
			return entry && entry.purpose !== 'download' && SESSION_EVENT_TYPES.indexOf(entry.type) >= 0
				&& Number.isFinite(Number(entry.time)) && Number(entry.time) > 0;
		});
	}
	function makeSession(key, events, extra) {
		var list = events.slice().sort(function (left, right) { return Number(left.time) - Number(right.time); });
		var session = {
			key: key,
			baseKey: (extra && extra.baseKey) || sessionBaseKey(list[0] || {}),
			sessionId: extra && extra.sessionId ? String(extra.sessionId) : null,
			events: list, entry: null, live: false, title: 'Unknown title', rawState: '',
			start: 0, end: 0, position: 0, duration: 0, reason: '', updated: 0
		};
		for (var index = 0; index < list.length; index += 1) {
			var event = list[index];
			if (event.title) session.title = event.title;
			// A grouped server row carries startedAt from its watch_started
			// record; that is the session start, not the latest heartbeat time.
			if (!session.start) session.start = Number(event.startedAt) || Number(event.time) || 0;
			if (event.state) session.rawState = String(event.state);
			// A grouped server row uses `time` for the session start and
			// `updated` for the last heartbeat/end. The ended record's updated
			// is the end; a watch_started record is never ended, so it never
			// contributes here.
			if (event.state === 'ended' || event.state === 'failed') session.end = Number(event.updated) || Number(event.time) || 0;
			if (Number(event.position) > 0) session.position = Number(event.position);
			if (Number(event.duration) > 0) session.duration = Number(event.duration);
			if (event.reason) session.reason = String(event.reason);
			var updated = Number(event.updated) || Number(event.time) || 0;
			if (updated > session.updated) session.updated = updated;
		}
		if (!session.updated) session.updated = session.end || session.start;
		return session;
	}
	function sessionIsServerGrouped(events) {
		return events.some(function (entry) { return entry.sessionId !== undefined && entry.sessionId !== null && entry.sessionId !== ''; });
	}
	function serverGroupedSessions(events) {
		var buckets = new Map();
		for (var entry of events) {
			var id = entry.sessionId === undefined || entry.sessionId === null || entry.sessionId === '' ? '' : String(entry.sessionId);
			var key = id ? 'session:' + id : 'event:' + String(entry.id || (entry.time + '|' + sessionBaseKey(entry)));
			var bucket = buckets.get(key);
			if (!bucket) { bucket = { key: key, sessionId: id || null, baseKey: sessionBaseKey(entry), events: [] }; buckets.set(key, bucket); }
			bucket.events.push(entry);
		}
		var sessions = [];
		for (var bucket of buckets.values()) sessions.push(makeSession(bucket.key, bucket.events, { baseKey: bucket.baseKey, sessionId: bucket.sessionId }));
		return sessions;
	}
	function heuristicSessions(events) {
		var groups = new Map();
		for (var entry of events) {
			var base = sessionBaseKey(entry);
			if (!groups.has(base)) groups.set(base, []);
			groups.get(base).push(entry);
		}
		var sessions = [];
		for (var pair of groups) {
			var base = pair[0], bucket = pair[1];
			bucket.sort(function (left, right) { return Number(left.time) - Number(right.time); });
			var segment = [];
			var flush = function () {
				if (!segment.length) return;
				var start = Number(segment[0].time) || 0;
				sessions.push(makeSession(base + '|' + start, segment, { baseKey: base, sessionId: null }));
				segment = [];
			};
			for (var event of bucket) {
				if (segment.length && Number(event.time) - Number(segment[segment.length - 1].time) > SESSION_GAP_MS) flush();
				segment.push(event);
			}
			flush();
		}
		return sessions;
	}
	// Merge the live active[] entry into its session. A server sessionId is
	// authoritative; without one, the same identity/device/title is used only
	// when the live start is within the six-hour window of the ended session.
	function mergeLiveSessions(sessions, snapshot) {
		var active = ((snapshot && snapshot.active) || []).filter(function (entry) { return entry && entry.purpose !== 'download'; });
		for (var entry of active) {
			var id = entry.sessionId ? String(entry.sessionId) : '';
			var base = sessionBaseKey(entry);
			var match = id ? sessions.find(function (session) { return session.sessionId === id; }) : null;
			if (!match) {
				// Prefer the live entry's start (time), not its latest heartbeat:
				// a session older than six hours must still match its own ended
				// row instead of creating a second live duplicate.
				var at = Number(entry.firstSeen) || Number(entry.time) || Number(entry.updated) || Date.now();
				match = sessions.find(function (session) {
					if (session.live || session.baseKey !== base) return false;
					var anchor = session.end || session.start;
					return anchor > 0 && Math.abs(at - anchor) <= SESSION_GAP_MS;
				});
			}
			if (!match) {
				var fallbackKey = 'session:' + (id || (base + '|' + (Number(entry.firstSeen) || Number(entry.time) || Number(entry.updated) || Date.now())));
				match = makeSession(fallbackKey, [], { baseKey: base, sessionId: id || null });
				match.title = entry.title || 'Unknown title';
				sessions.push(match);
			}
			match.live = true;
			match.entry = entry;
			match.title = entry.title || match.title;
			match.rawState = String(entry.state || 'playing');
			match.updated = Number(entry.updated) || match.updated;
			if (Number(entry.position) > 0) match.position = Number(entry.position);
			if (Number(entry.duration) > 0) match.duration = Number(entry.duration);
			if (!match.start) match.start = Number(entry.firstSeen) || Number(entry.time) || Number(entry.updated) || 0;
			match.end = 0;
		}
	}
	function finalizeSession(session) {
		var raw = String(session.rawState || (session.entry && session.entry.state) || '').toLowerCase();
		if (session.live) {
			// A live entry is the current truth even when its last logged event
			// still says buffering or requested.
			session.state = raw === 'requested' ? 'starting' : (raw === 'paused' || raw === 'buffering') ? raw : 'playing';
		} else {
			// A session that is no longer live has ended, unless it failed.
			session.state = raw === 'failed' ? 'failed' : 'ended';
		}
		session.stateLabel = SESSION_STATE_LABELS[session.state] || SESSION_STATE_LABELS[raw] || 'Ended';
		if (!session.start && session.updated) session.start = session.updated;
		return session;
	}
	function buildSessions(snapshot, now) {
		var events = sessionEventList(snapshot);
		var sessions = sessionIsServerGrouped(events) ? serverGroupedSessions(events) : heuristicSessions(events);
		mergeLiveSessions(sessions, snapshot);
		for (var session of sessions) finalizeSession(session);
		var at = Number(now) || Date.now();
		sessions.sort(function (left, right) {
			if (left.live !== right.live) return left.live ? -1 : 1;
			var a = left.live ? left.updated : (left.end || left.start);
			var b = right.live ? right.updated : (right.end || right.start);
			return b - a || String(left.key).localeCompare(String(right.key));
		});
		for (var item of sessions) item.dayKey = ukDayKey(item.start) || ukDayKey(at);
		return sessions;
	}
	// Oldest event first, plus a final "now" item for a live session. A
	// grouped row uses time/startedAt for the session start and updated for the
	// end, so an ended/failed event contributes a Starting item at the start
	// and a terminal item at the last heartbeat; the terminal stamp then agrees
	// with the Ended row. The live now item is always appended at session.updated,
	// even when the state string did not change.
	function sessionHistory(session) {
		var events = session.events || [];
		var items = [];
		var push = function (item) {
			var previous = items[items.length - 1];
			if (previous && previous.time === item.time && previous.state === item.state) {
				if (item.reason) previous.reason = item.reason;
				return;
			}
			items.push(item);
		};
		for (var index = 0; index < events.length; index += 1) {
			var event = events[index];
			var state = String(event.state || '').toLowerCase();
			var at = Number(event.time) || 0;
			if (state === 'ended' || state === 'failed') {
				// A folded server row is the only record for the session and
				// carries the start in time/startedAt; a raw fallback event may
				// also carry startedAt. Emit the Starting item only when there is
				// a meaningful start, otherwise an earlier event supplies it.
				if (index === 0 || Number(event.startedAt)) {
					push({ time: Number(event.startedAt) || at, state: 'requested', reason: '' });
				}
				push({ time: Number(event.updated) || at, state: state, reason: event.reason || '' });
			} else {
				push({ time: at, state: state, reason: event.reason || '' });
			}
		}
		if (session.live) {
			items.push({ time: Number(session.updated) || Date.now(),
				state: String(session.rawState || 'playing').toLowerCase(), reason: '' });
		}
		items.sort(function (left, right) { return left.time - right.time; });
		return items;
	}
	function mergedEntry(session) {
		var merged = {};
		var entries = (session.events || []).concat(session.entry ? [session.entry] : []);
		for (var entry of entries) {
			for (var key in entry) {
				if (!Object.prototype.hasOwnProperty.call(entry, key)) continue;
				if (entry[key] === undefined || entry[key] === null || entry[key] === '') continue;
				merged[key] = entry[key];
			}
		}
		return merged;
	}
	function historyStateLabel(state) {
		var key = String(state || '').toLowerCase();
		if (key === 'inactive') return SESSION_STATE_LABELS.ended;
		return SESSION_STATE_LABELS[key] || (key ? key.replace(/_/g, ' ') : '');
	}
	function historyStateClass(state) {
		var key = String(state || '').toLowerCase();
		return 'is-' + (key === 'inactive' ? 'ended' : (key || 'ended'));
	}

	function netBadge(entry) {
		var access = accessOf(entry);
		var route = routeOf(entry);
		var text = access.label + (route ? ' · ' + ROUTE_SHORT[route.kind] : '');
		return badge(text, 'net-' + access.kind, access.detail + (route ? ' ' + route.label + ': ' + route.detail : ''));
	}

	function sessionProgressNode(session) {
		var cell = element('span', undefined, 'session-progress');
		if (session.state === 'failed') {
			cell.append(element('span', session.reason || 'Playback failed', 'session-reason'));
			return cell;
		}
		if (Number(session.position) > 0) {
			if (Number(session.duration) > 0) {
				var percent = Math.min(100, Math.round(Number(session.position) / Number(session.duration) * 100));
				var bar = element('span', undefined, 'activity-progress');
				setAttr(bar, 'role', 'progressbar');
				setAttr(bar, 'aria-valuemin', 0);
				setAttr(bar, 'aria-valuemax', 100);
				setAttr(bar, 'aria-valuenow', percent);
				setAttr(bar, 'aria-label', percent + '% watched');
				var fill = element('span', undefined, 'activity-progress-fill');
				if (fill.style) fill.style.width = percent + '%';
				bar.append(fill);
				cell.append(bar);
				cell.append(element('span', session.live
					? formatDuration(session.position) + ' / ' + formatDuration(session.duration)
					: formatMinutes(Math.floor(Number(session.position) / 60)) + ' of ' + formatMinutes(Math.floor(Number(session.duration) / 60)),
				'session-progress-text'));
			} else {
				cell.append(element('span', 'At ' + formatDuration(session.position), 'session-progress-text'));
			}
		} else if (!session.live) {
			cell.append(element('span', 'No position recorded', 'session-progress-text'));
		}
		return cell;
	}

	function sessionRow(session, options) {
		var entry = mergedEntry(session);
		var row = element('button', undefined, 'session-row');
		setAttr(row, 'type', 'button');
		setAttr(row, 'aria-haspopup', 'dialog');
		if (row.dataset) row.dataset.sessionKey = String(session.key);
		var state = element('span', undefined, 'session-state is-' + session.state);
		state.append(element('span', undefined, 'session-dot'), element('span', session.stateLabel));
		var main = element('span', undefined, 'session-main');
		main.append(element('span', session.title || 'Unknown title', 'session-title'));
		var meta = element('span', undefined, 'session-meta');
		meta.append(identityBadge(entry), deviceBadge(entry), netBadge(entry));
		main.append(meta);
		var time = element('span', undefined, 'session-time');
		if (Number(session.start) > 0) {
			var stamp = element('time', clockTime(session.start));
			setAttr(stamp, 'datetime', new Date(Number(session.start)).toISOString());
			time.append(stamp, element('span', relativeTime(session.start), 'session-ago'));
		} else {
			time.append(element('span', 'Time not recorded', 'session-ago'));
		}
		row.append(state, main, sessionProgressNode(session), time);
		if (typeof row.addEventListener === 'function' && options && typeof options.onOpen === 'function') {
			row.addEventListener('click', function () { options.onOpen(session, row); });
		}
		return row;
	}

	function renderConnections(container, snapshot, options) {
		options = options || {};
		var sessions = buildSessions(snapshot, options.now);
		if (!container) return sessions;
		container.replaceChildren();
		if (options.readOnly) container.append(element('p', 'Ended sessions need the full activity feed (administrator).', 'auth-note act-readonly-note'));
		var live = sessions.filter(function (session) { return session.live; })
			.sort(function (left, right) { return right.updated - left.updated; });
		var past = sessions.filter(function (session) { return !session.live; })
			.sort(function (left, right) { return (right.end || right.start) - (left.end || left.start); });
		if (live.length) {
			var group = element('div', undefined, 'live-group');
			var label = element('p', undefined, 'live-label');
			label.append(element('span', undefined, 'live-dot'), element('span', 'Live now'));
			group.append(label);
			for (var session of live) group.append(sessionRow(session, options));
			container.append(group);
		}
		var days = new Map();
		for (var ended of past) {
			var key = ended.dayKey || ukDayKey(ended.start);
			if (!days.has(key)) days.set(key, []);
			days.get(key).push(ended);
		}
		var keys = Array.from(days.keys()).sort(function (left, right) { return left < right ? 1 : left > right ? -1 : 0; });
		for (var day of keys) {
			var heading = element('h3', dayLabelFor(day, options.now), 'act-day');
			container.append(heading);
			for (var pastSession of days.get(day)) container.append(sessionRow(pastSession, options));
		}
		if (!live.length && !past.length) {
			container.append(element('p', options.empty || 'No playback sessions in the retained window.', 'activity-empty'));
		}
		return sessions;
	}

	/* Downloading now uses the same row anatomy as a connection: state dot,
	 * title, identity/device/network, percent progress and last update. It is
	 * not a playable session, so it is a static row, not a dialog trigger. */
	function downloadByteText(value) {
		var bytes = finiteNumber(value);
		if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
		if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
		if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
		return Math.round(bytes) + ' B';
	}
	function downloadRow(entry) {
		var row = element('div', undefined, 'session-row session-row-static');
		var state = element('span', undefined, 'session-state is-downloading');
		state.append(element('span', undefined, 'session-dot'), element('span', 'Downloading'));
		var main = element('span', undefined, 'session-main');
		main.append(element('span', entry.title || 'Unknown title', 'session-title'));
		var meta = element('span', undefined, 'session-meta');
		meta.append(identityBadge(entry), deviceBadge(entry), netBadge(entry));
		main.append(meta);
		var bytes = finiteNumber(entry.bytes);
		var total = finiteNumber(entry.totalBytes);
		var progress = element('span', undefined, 'session-progress');
		if (total > 0) {
			var percent = Math.min(100, Math.floor(bytes / total * 100));
			var bar = element('span', undefined, 'activity-progress');
			setAttr(bar, 'role', 'progressbar');
			setAttr(bar, 'aria-valuemin', 0);
			setAttr(bar, 'aria-valuemax', 100);
			setAttr(bar, 'aria-valuenow', percent);
			setAttr(bar, 'aria-label', percent + '% downloaded');
			var fill = element('span', undefined, 'activity-progress-fill');
			if (fill.style) fill.style.width = percent + '%';
			bar.append(fill);
			progress.append(bar, element('span', percent + '% - ' + downloadByteText(bytes) + ' of ' + downloadByteText(total), 'session-progress-text'));
		} else {
			progress.append(element('span', downloadByteText(bytes) + ' transferred', 'session-progress-text'));
		}
		var time = element('span', undefined, 'session-time');
		time.append(element('span', 'Updated ' + relativeTime(entry.updated), 'session-ago'));
		row.append(state, main, progress, time);
		return row;
	}
	function renderDownloadRows(container, snapshot, options) {
		if (!container) return 0;
		var downloads = (Array.isArray(snapshot && snapshot.downloads) ? snapshot.downloads : []).filter(Boolean);
		container.replaceChildren();
		for (var entry of downloads) container.append(downloadRow(entry));
		return downloads.length;
	}

	function detailList(lines) {
		var list = element('dl', undefined, 'activity-detail-list');
		for (var line of lines) {
			if (!line) continue;
			var value = line.value;
			if (value === undefined || value === null || value === '') continue;
			var cell = element('dd');
			if (typeof root.Node !== 'undefined' && value instanceof root.Node) cell.append(value);
			else cell.textContent = String(value);
			list.append(element('dt', line.label), cell);
		}
		return list;
	}

	function sessionPositionNode(session) {
		if (!(Number(session.position) > 0)) return null;
		var wrap = element('span');
		if (Number(session.duration) > 0) {
			var percent = Math.min(100, Math.round(Number(session.position) / Number(session.duration) * 100));
			var bar = element('span', undefined, 'activity-progress session-position-bar');
			setAttr(bar, 'role', 'progressbar');
			setAttr(bar, 'aria-valuemin', 0);
			setAttr(bar, 'aria-valuemax', 100);
			setAttr(bar, 'aria-valuenow', percent);
			var fill = element('span', undefined, 'activity-progress-fill');
			if (fill.style) fill.style.width = percent + '%';
			bar.append(fill);
			wrap.append(element('span', 'Watched ' + formatDuration(session.position) + ' of ' + formatDuration(session.duration) + ' (' + percent + '%) ', 'session-position-text'), bar);
		} else {
			wrap.append(element('span', 'At ' + formatDuration(session.position)));
		}
		return wrap;
	}

	// The modal body and the no-<dialog> fallback render the same sections.
	function sessionSections(session) {
		var entry = mergedEntry(session);
		var route = routeOf(entry);
		var identity = identityOf(entry);
		var device = deviceOf(entry);
		var access = accessOf(entry);
		var sections = [];
		var section = function (title, content) {
			// An empty dl would leave a bare heading (for example a lone
			// "Playback" on a session with no playback diagnostics). Only add
			// the section when it has something to say.
			if (!content || (content.children && content.children.length === 0)) return;
			var node = element('section', undefined, 'session-dialog-section');
			node.append(element('h3', title), content);
			sections.push(node);
		};
		section('Viewer', detailList([
			{ label: 'Identity', value: identity.text },
			{ label: 'Account', value: entry.email },
			{ label: 'Device class', value: device.label },
			{ label: 'Device name', value: entry.deviceName },
			{ label: 'Client', value: entry.client },
			{ label: 'Browser', value: entry.browser }
		]));
		section('Network', detailList([
			{ label: 'Access', value: access.label + ' - ' + access.detail.charAt(0).toLowerCase() + access.detail.slice(1) },
			{ label: 'IP address', value: entry.ip },
			{ label: 'IP source', value: entry.ipSource },
			{ label: 'Media address', value: entry.mediaIp },
			{ label: 'Media route', value: route ? route.label + ' - ' + route.detail : '' },
			{ label: 'Remote transfer', value: entry.remoteMbps !== undefined ? finiteNumber(entry.remoteMbps) + ' Mbps (10-second average)' : '' }
		]));
		section('Playback', detailList([
			{ label: 'Method', value: entry.method },
			{ label: 'Conversion reason', value: entry.conversionReason },
			{ label: 'Codecs', value: [entry.videoCodec, entry.audioCodec, entry.resolution].filter(Boolean).join(' · ') },
			{ label: 'Quality', value: entry.qualityMbps ? finiteNumber(entry.qualityMbps) + ' Mbps ceiling; source ' + (entry.sourceMbps || 'unknown') + ' Mbps'
				: (entry.sourceMbps ? 'Source ' + finiteNumber(entry.sourceMbps) + ' Mbps' : '') },
			{ label: 'Local fallback', value: entry.localFallback && entry.localFallback !== 'none' ? entry.localFallback : '' },
			{ label: 'Reason', value: session.state === 'failed' ? (session.reason || entry.reason) : '' }
		]));
		section('Position and times', detailList([
			{ label: 'Position', value: sessionPositionNode(session) },
			{ label: 'Started', value: session.start ? fullTime(session.start) + ' (' + relativeTime(session.start) + ')' : '' },
			{ label: 'Ended', value: !session.live && session.end ? fullTime(session.end) + ' (' + relativeTime(session.end) + ')' : '' },
			{ label: 'Last update', value: session.live && session.updated ? fullTime(session.updated) + ' (' + relativeTime(session.updated) + ')' : '' }
		]));
		var history = element('ol', undefined, 'session-history');
		for (var item of sessionHistory(session)) {
			var row = element('li');
			row.append(element('span', clockTime(item.time), 'hist-time'),
				element('span', historyStateLabel(item.state), 'hist-state ' + historyStateClass(item.state)));
			if (item.reason) row.append(element('span', '(' + item.reason + ')', 'hist-note'));
			history.append(row);
		}
		if (!history.children.length) history.append(element('li', 'No individual events were recorded for this session.', 'hist-note'));
		section('Session history', history);
		return sections;
	}

	function sessionHeadline(session) {
		return session.stateLabel.toUpperCase() + (session.start ? ' · STARTED ' + clockTime(session.start) : '');
	}

	function renderSessionDetail(session) {
		var output = element('div', undefined, 'session-detail');
		for (var section of sessionSections(session)) output.append(section);
		return output;
	}

	function dailyText(person) {
		if (!person || person.dailySeconds === null || person.dailySeconds === undefined) return 'No daily account window';
		var used = Math.max(0, Math.floor(finiteNumber(person.dailySeconds)));
		var limit = Number(person.dailyLimitSeconds);
		var text = formatMinutes(Math.floor(used / 60));
		if (Number.isFinite(limit) && limit > 0) text += ' of ' + formatMinutes(Math.floor(limit / 60));
		return text + ' today' + (person.dailyTimezone ? ' (' + person.dailyTimezone + ')' : '');
	}

	function loginText(person) {
		var time = Number(person && person.lastLogin);
		if (!Number.isFinite(time) || time <= 0) return 'No successful sign-in recorded';
		return formatTime(time) + ' (' + relativeTime(time) + ')';
	}

	function renderViewingTotals(container, snapshot, options) {
		if (!container) return;
		var users = ((snapshot && snapshot.viewing && snapshot.viewing.users) || []).slice(0, 100);
		container.replaceChildren();
		if (!users.length) {
			container.append(element('p', 'No viewing time has been recorded yet.', 'activity-empty'));
			return;
		}
		var scroll = element('div', undefined, 'table-scroll');
		var table = element('table', undefined, 'activity-table');
		var head = element('thead'), headRow = element('tr');
		for (var heading of ['Viewer', 'Total watched', 'Today', 'Last successful sign-in']) headRow.append(element('th', heading));
		head.append(headRow);
		var body = element('tbody');
		for (var person of users) {
			var row = element('tr');
			row.append(element('td', person.name || 'Unknown viewer'), element('td', formatMinutes(person.minutes)),
				element('td', dailyText(person)), element('td', loginText(person)));
			body.append(row);
		}
		table.append(head, body);
		scroll.append(table);
		container.append(scroll);
		if (((snapshot.viewing.users || []).length) > 100) container.append(element('p', 'Showing the first 100 viewers.', 'auth-note'));
	}

	function renderBrowsers(container, snapshot, options) {
		if (!container) return;
		var browsers = newestFirst((snapshot && snapshot.browsers) || [], function (entry) { return entry && entry.created; }).slice(0, 100);
		container.replaceChildren();
		if (!browsers.length) {
			container.append(element('p', 'No saved remote browsers.', 'activity-empty'));
			return;
		}
		var scroll = element('div', undefined, 'table-scroll');
		var table = element('table', undefined, 'activity-table');
		var head = element('thead'), headRow = element('tr');
		for (var heading of ['Viewer', 'Device', 'Signed in', 'Last seen', '']) headRow.append(element('th', heading));
		head.append(headRow);
		var body = element('tbody');
		for (const browser of browsers) {
			var local = Boolean(browser.localBrowser);
			var view = Object.assign({}, browser, { local: local, home: local, personName: browser.personName || '' });
			var row = element('tr');
			if (typeof row.setAttribute === 'function') row.setAttribute('data-browser-id', String(browser.id || ''));
			var who = element('td'); who.append(identityBadge(view), document.createTextNode(' '), accessBadge(view));
			var device = element('td'); device.append(deviceBadge(view));
			var action = element('td');
			var button = element('button', 'Sign out', 'button secondary');
			if (button.dataset) button.dataset.browserId = String(browser.id || '');
			button.onclick = (options && options.onSignOut) ? () => options.onSignOut(browser) : () => {};
			action.append(button);
			row.append(who, device, element('td', formatTime(browser.created)),
				element('td', Number.isFinite(Number(browser.lastSeen)) ? formatTime(browser.lastSeen) : 'Not recorded'), action);
			body.append(row);
		}
		table.append(head, body);
		scroll.append(table);
		container.append(scroll);
		if (((snapshot.browsers || []).length) > 100) container.append(element('p', 'Showing the first 100 saved browsers.', 'auth-note'));
	}

	root.TellyboxActivitySummary = {
		element: element,
		deviceOf: deviceOf,
		identityOf: identityOf,
		accessOf: accessOf,
		routeOf: routeOf,
		deviceBadge: deviceBadge,
		identityBadge: identityBadge,
		accessBadge: accessBadge,
		statusBadge: statusBadge,
		metrics: metricList,
		renderMetrics: renderMetrics,
		renderMetricsCompact: renderMetricsCompact,
		renderWatching: renderWatching,
		buildSessions: buildSessions,
		renderConnections: renderConnections,
		renderDownloadRows: renderDownloadRows,
		renderSessionDetail: renderSessionDetail,
		sessionSections: sessionSections,
		sessionHistory: sessionHistory,
		sessionBaseKey: sessionBaseKey,
		sessionIdentityKey: sessionIdentityKey,
		sessionHeadline: sessionHeadline,
		dayLabelFor: dayLabelFor,
		clockTime: clockTime,
		fullTime: fullTime,
		ukDayKey: ukDayKey,
		SESSION_GAP_MS: SESSION_GAP_MS,
		renderViewingTotals: renderViewingTotals,
		renderBrowsers: renderBrowsers,
		formatDuration: formatDuration,
		formatMinutes: formatMinutes,
		relativeTime: relativeTime,
		formatTime: formatTime,
		newestFirst: newestFirst
	};
})(typeof globalThis !== 'undefined' ? globalThis : this);
