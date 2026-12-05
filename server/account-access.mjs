// Per-account capability gate. Account expiry is handled earlier, on every
// authenticated request; this module answers only "which content source may
// this account use?". A route is grouped exactly as the feature spec groups
// it, even where a handler can also return another source (for example
// /api/web/items can describe a local item but is part of the VOD surface).
// Such ambiguous routes deliberately follow the spec's route-group gate so a
// client cannot reach a disabled surface through a shared handler.
//
// Express routing is case-insensitive by default, so every match here is too.
// That keeps the gate in front of /API/LIVE-GUIDE as well as /api/live-guide.
//
// Known limit: a bare Jellyfin recording GUID is indistinguishable from any
// other local library item at the route gate, so it is classified as local.
// Recording APIs, dispatch-recording-* playback and the recordings rows are
// still blocked when the recordings capability is off.

const labels = { live: 'Live TV', vod: 'On-demand video', local: 'The local library', recordings: 'Recordings' };

const routes = [
	// Live: guide, live rails, sports, non-stop browse and catch-up.
	{ methods: ['GET', 'HEAD'], match: /^\/api\/live-guide$/i, capabilities: ['live'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/web\/live-guide$/i, capabilities: ['live'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/dispatcharr\/channels(?:\/|$)/i, capabilities: ['live'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/catchup(?:\/|$)/i, capabilities: ['live'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/sport-today$/i, capabilities: ['live'] },
	{ methods: ['POST'], match: /^\/api\/continue-watching$/i, capabilities: ['live'] },

	// VOD: home, catalogue, discovery, search, releases and similar.
	{ methods: ['GET', 'HEAD', 'POST'], match: /^\/api\/web\/items(?:\/|$)/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD', 'POST'], match: /^\/api\/web\/home(?:\/|$)/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD', 'POST'], match: /^\/api\/web\/similar$/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/web\/play-target(?:\/|$)/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/search$/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/web\/recommendations$/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/web\/releases(?:\/|$)/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/releases(?:\/|$)/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/newly-available$/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/coming-soon$/i, capabilities: ['vod'] },

	// Local library. The livetv branch of /api/items is live, not local.
	{ methods: ['GET', 'HEAD'], match: /^\/api\/libraries$/i, capabilities: ['local'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/items(?:\/|$)/i, capabilities: req => {
		if (/^\/api\/items\/?$/i.test(req.path) && req.query?.type === 'livetv') return ['live'];
		if (/^\/api\/items\/?$/i.test(req.path) && req.query?.type === 'recordings') return ['local', 'recordings'];
		return ['local'];
	} },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/local-recordings$/i, capabilities: ['local', 'recordings'] },

	// Recordings, including the on-disk recording file surface.
	{ methods: ['GET', 'HEAD', 'POST'], match: /^\/api\/recordings(?:\/|$)/i, capabilities: ['recordings'] },
	{ methods: ['GET', 'HEAD', 'POST'], match: /^\/api\/recording-files(?:\/|$)/i, capabilities: ['recordings'] },

	// Artwork. These are metadata/art only, never media, but they still reveal
	// titles. /images is local-library art; the web art routes are VOD art.
	{ methods: ['GET', 'HEAD'], match: /^\/images(?:\/|$)/i, capabilities: ['local'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/web\/art(?:\/|$)/i, capabilities: ['vod'] },
	{ methods: ['GET', 'HEAD'], match: /^\/api\/web\/tmdb-art(?:\/|$)/i, capabilities: ['vod'] }
];

export function playbackCapability(session) {
	if (!session) return 'local';
	const id = String(session.itemId || '');
	if (session.nonstop || session.live === true || /^dispatch-live-/i.test(id) || /^catchup[-:]/i.test(id)
		|| ['live', 'nonstop', 'catchup'].includes(session.relayMode)) return 'live';
	if (/^dispatch-recording-/i.test(id)) return 'recordings';
	if (/^dispatch-/i.test(id)) return 'vod';
	return 'local';
}

export function deniedPlaybackCapability(capabilities, session) {
	const capability = playbackCapability(session);
	return capabilities?.[capability] === false ? capability : '';
}

export function capabilityForDownload(item) {
	return item?.Source === 'streamed' || /^dispatch-/i.test(String(item?.Id || '')) ? 'vod' : 'local';
}

// The download routes are shared by local and streamed sources in the product
// surface. Fail closed if either catalogue capability is off so a future
// source or a shared item cannot be used to bypass the other.
export function downloadCapabilityDenial(capabilities) {
	return ['local', 'vod'].find(name => capabilities?.[name] === false) || '';
}

function ruleFor(req) {
	if (req.method === 'POST' && /^\/api\/play$/i.test(req.path)) {
		const id = String(req.body?.id || '');
		if (!id) return { capabilities: [] };
		if (/^dispatch-live-/i.test(id) || /^catchup[-:]/i.test(id)) return { capabilities: ['live'] };
		if (/^dispatch-recording-/i.test(id)) return { capabilities: ['recordings'] };
		if (/^dispatch-/i.test(id)) return { capabilities: ['vod'] };
		return { capabilities: ['local'] };
	}
	for (const route of routes) {
		if (!route.methods.includes(req.method) || !route.match.test(req.path)) continue;
		return { capabilities: typeof route.capabilities === 'function' ? route.capabilities(req) : route.capabilities };
	}
	return { capabilities: [] };
}

export function routeCapabilities(req) {
	return ruleFor(req).capabilities;
}

export function createCapabilityGuard(resolveCapabilities) {
	return function capabilityGuard(req, res, next) {
		const rule = ruleFor(req);
		if (!rule.capabilities.length) return next();
		const access = resolveCapabilities(req.jserverViewer, req);
		const denied = rule.capabilities.find(name => access?.[name] === false);
		if (!denied) return next();
		return res.status(403).json({
			error: `${labels[denied]} is not available for this account.`,
			code: 'CAPABILITY_DISABLED',
			capability: denied,
			capabilities: access
		});
	};
}
