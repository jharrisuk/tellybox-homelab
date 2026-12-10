import { createTrending, trendingGroups, trendingNote } from './trending.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { score } from './insights.mjs';
import { normalizeRating } from './vod-metadata.mjs';
import { createDiscoveryFeeds, discoveryOrder, genreNames, providers, interests, providerNote, discoverFilters, filterFields, ratingAllows, languageAllows, ukTvChartRows } from './discovery-feeds.mjs';
import { createDiscoverCache, stableQueryKey } from './discover-cache.mjs';

// Public-cache presentation schema. Bumped when a field the discover snapshot
// persists is added or changed, so pre-change snapshots are invalidated once
// instead of being served until their TTL. `discover-128c` invalidates the
// pre-0.26.125 snapshots that lack `originalLanguage` and the canonical rating.
export const DISCOVER_CACHE_SCHEMA = 'discover-128c';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const validType = value => ['movie', 'tv'].includes(value);
const validId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= 2147483647;
const activeRequests = media => (media?.requests || []).filter(r => !r.is4k && [1, 2, 5].includes(r.status));
const labels = { 1: 'Not requested', 2: 'Awaiting approval', 3: 'Requested', 4: 'Partly available', 5: 'Available', 6: 'Not available' };

export function mediaView(item, type = item.mediaType) {
	const media = item.mediaInfo || {};
	const active = activeRequests(media);
	let status = media.status || 1;
	if (status < 2 && active.length) status = active.some(r => r.status === 1) ? 2 : 3;
	const failed = (media.requests || []).some(r => !r.is4k && r.status === 4);
	const language = String(item.originalLanguage || item.original_language || '').toLowerCase();
	const ratings = [score('TMDB', item.voteAverage, 10, item.voteCount, Number.isInteger(item.id) && validType(type) ? `https://www.themoviedb.org/${type}/${item.id}` : null)].filter(Boolean);
	const rating = normalizeRating(ratings);
	return {
		id: item.id, type, genres: genreNames(item), title: String(item.title || item.name || 'Untitled').slice(0, 500),
		overview: String(item.overview || '').slice(0, 6000),
		originalLanguage: /^[a-z]{2}$/.test(language) ? language : null,
		poster: /^\/[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(item.posterPath || '') ? item.posterPath : null,
		date: String(item.releaseDate || item.firstAirDate || '').slice(0, 10),
		ratings,
		// Present only when known: homeCardView treats an absent rating as null,
		// never as 0.
		...(rating != null ? { rating } : {}),
		cast: Array.isArray(item.credits?.cast) ? item.credits.cast.filter(person => person && typeof person.name === 'string').slice(0, 8).map(person => ({ name: person.name.slice(0, 120), character: String(person.character || '').slice(0, 120) })) : [],
		status, statusLabel: failed && status < 4 ? 'Needs attention' : labels[status] || 'Not requested',
		watchId: /^[a-f0-9-]{32,36}$/i.test(media.jellyfinMediaId || '') ? media.jellyfinMediaId : null,
		requestable: type === 'tv' || (!active.length && ![2, 3, 4, 5].includes(status) && !failed),
		seasons: (item.seasons || []).filter(s => Number.isInteger(s.seasonNumber) && s.seasonNumber >= 0).map(s => {
			const available = (media.seasons || []).find(m => m.seasonNumber === s.seasonNumber);
			const requested = active.some(r => (r.seasons || []).some(rs => rs.seasonNumber === s.seasonNumber));
			const seasonStatus = available?.status || (requested ? 3 : 1);
			return { number: s.seasonNumber, name: s.name || `Season ${s.seasonNumber}`, episodes: s.episodeCount || 0,
				year: String(s.airDate || '').slice(0, 4),
				status: seasonStatus, statusLabel: labels[seasonStatus] || 'Not requested',
				requestable: s.episodeCount > 0 && !requested && ![2, 3, 5].includes(seasonStatus) };
		})
	};
}

// A cached public catalogue entry has no trustworthy request state: request
// status lives in Seerr's mediaInfo/requests, which is deliberately not
// persisted. On a cache hit return a neutral, honest status; the details
// dialog and any request action still use the live Seerr route.
const neutralStatus = item => {
	const rating = normalizeRating(item?.ratings);
	return { ...item, status: 6, statusLabel: 'Not in your library', requestable: false, watchId: null, seasons: [], ...(rating != null ? { rating } : {}) };
};

export function createSeerr({ config, fetcher = fetch, audit = () => {}, enrich = async items => items, library, trendingCachePath, discoverCache = null, chartSource = null }) {
	const locks = new Map();
	const metadata = new Map();
	async function call(route, body) {
		const c = config();
		if (!c?.key || !c.url) throw fail('Discovery is not connected to Seerr yet.', 503);
		let response;
		try {
			response = await fetcher(new URL('/api/v1' + route, c.url), {
				method: body ? 'POST' : 'GET', headers: { 'X-Api-Key': c.key, 'Content-Type': 'application/json' },
				body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(25000)
			});
		} catch { throw fail('Seerr is not responding. Please try again shortly.', 503); }
		if (!response.ok) throw fail(response.status === 409 ? 'This title has already been requested. Refresh its details.' : 'Seerr could not complete this action. Please refresh and try again.', response.status === 409 ? 409 : 502);
		try { return await response.json(); } catch { throw fail('Seerr returned an invalid response.', 502); }
	}
	function identify(type, id) {
		if (!validType(type) || !validId(id)) throw fail('Choose a valid film or TV show.');
		return `${type}/${Number(id)}`;
	}
	async function details(type, id) {
		const item = mediaView(await call('/' + identify(type, id)), type);
		if (!config()?.specials) for (const season of item.seasons) {
			if (season.number === 0 && season.requestable) { season.requestable = false; season.statusLabel = 'Specials disabled in Seerr'; }
		}
		return (await enrich([item]))[0];
	}
	// Production/origin countries are public catalogue metadata, cached briefly
	// so the "New UK titles" shelf does not refetch details on every visit.
	const originCache = new Map();
	async function originCountries(type, id) {
		const key = identify(type, id);
		const saved = originCache.get(key);
		if (saved && Date.now() - saved.time < 86400000) return saved.value;
		const data = await call('/' + key);
		const value = [...new Set([
			...(data?.productionCountries || []),
			...(data?.originCountry || [])
		].map(country => typeof country === 'string' ? country : country?.iso_3166_1).filter(code => /^[A-Z]{2}$/.test(code || '')))];
		originCache.set(key, { value, time:Date.now() });
		if (originCache.size > 300) originCache.delete(originCache.keys().next().value);
		return value;
	}
	// UK TV fallback only: TV discover results carry originCountry, so this is
	// used when that field is empty. A detail failure is recorded as unchecked
	// (the caller keeps the title rather than emptying the rail).
	const ukOriginCache = new Map();
	async function ukTvOrigin(type, id) {
		const key = identify(type, id);
		const saved = ukOriginCache.get(key);
		if (saved && Date.now() - saved.time < 86400000) return saved.value;
		try {
			const data = await call('/' + key);
			const value = {
				countries:[...new Set([
					...(data?.productionCountries || []),
					...(data?.originCountry || [])
				].map(country => typeof country === 'string' ? country : country?.iso_3166_1).filter(code => /^[A-Z]{2}$/.test(code || '')))],
				networks:(data?.networks || []).map(network => network?.name).filter(name => typeof name === 'string')
			};
			ukOriginCache.set(key, { value, time:Date.now() });
			if (ukOriginCache.size > 300) ukOriginCache.delete(ukOriginCache.keys().next().value);
			return value;
		} catch {
			const value = { countries:[], networks:[], checked:false };
			ukOriginCache.set(key, { value, time:Date.now() });
			return value;
		}
	}
	// Raw upstream catalogue read. Cacheable only when it contains no search
	// relevance, viewer identity or workflow state.
	async function browseRaw(query, page, type, sort, excludeDocumentaries, filter = {}) {
		const searching = Boolean(query.trim());
		// Search is never rating-filtered: findability beats a quality floor.
		const filters = discoverFilters(searching ? {} : filter);
		const order = discoveryOrder(type, sort);
		const catalogue = { all: 'trending', movie: 'movies', tv: 'tv' }[type];
		const params = new URLSearchParams({ page:String(page) });
		if (!searching && sort !== 'popular') for (const [key, value] of Object.entries(order)) params.set(key, value);
		if (!searching && filters.minRating > 0) {
			params.set('voteAverageGte', String(filters.minRating));
			params.set('voteCountGte', String(Math.max(25, Number(order.voteCountGte) || 0)));
		}
		// `docLanguage` is documentaries-only and does not apply to general
		// browse; general browse only honours `minRating` and `excludeDocumentaries`.
		// Seerr search is mixed. Skip empty filtered pages, with bounded upstream work.
		let cursor = page;
		for (let attempt = 0; attempt < 3; attempt++) {
			if (cursor !== page) params.set('page', String(cursor));
			const data = await call(searching ? `/search?query=${encodeURIComponent(query.trim())}&page=${cursor}` : `/discover/${catalogue}?${params}`);
			const pages = Math.min(data.totalPages || 1, 100);
			const items = (data.results || []).filter(i => validType(i.mediaType) && (type === 'all' || i.mediaType === type)).map(i => mediaView(i))
				.filter(i => !excludeDocumentaries || !i.genres.includes('Documentary'))
				.filter(i => ratingAllows(i, filters.minRating));
			if (items.length || (!searching && !excludeDocumentaries) || cursor >= pages || attempt === 2) return { page: cursor, pages, items };
			cursor++;
		}
	}
	// Public reads recompose per request. A miss keeps the fresh upstream view;
	// a hit replays only cached catalogue metadata through current enrichment and
	// a neutral request-status overlay. Cached metadata is never playback proof.
	async function publicRead(key, loader) {
		if (!discoverCache) {
			const data = await loader();
			return { ...data, items: await enrich(data.items || []) };
		}
		const snapshot = await discoverCache.get(key, loader);
		const items = snapshot.cacheState === 'miss' ? snapshot.items || [] : (snapshot.items || []).map(neutralStatus);
		return { ...snapshot, items: await enrich(items) };
	}
	async function browse(query = '', page = 1, type = 'all', sort = 'popular', excludeDocumentaries = false, filter = {}) {
		if (typeof query !== 'string' || query.length > 200 || !Number.isInteger(page) || page < 1 || page > 100 || !['all', 'movie', 'tv'].includes(type)) throw fail('Invalid search.');
		const searching = Boolean(query.trim());
		if (searching && sort !== 'popular') throw fail('Search results are ordered by relevance. Clear the search to browse by rating or date.');
		const filters = discoverFilters(filter);
		if (searching || !discoverCache) {
			const result = await browseRaw(query, page, type, sort, excludeDocumentaries, filters);
			return { ...result, items: await enrich(result.items) };
		}
		// The key is the normalised public query, never today's date: the loader
		// applies releaseDate<=today at refresh time instead. `docLanguage` is
		// documentaries-only, so it never enters the general browse key.
		const key = stableQueryKey('browse', { type, sort, page, exclude: excludeDocumentaries ? 1 : 0, ...filterFields(filters) });
		return publicRead(key, () => browseRaw(query, page, type, sort, excludeDocumentaries, filters));
	}
	async function requests(page = 1) {
		if (!Number.isInteger(page) || page < 1 || page > 100) throw fail('Invalid page.');
		const data = await call(`/request?take=20&skip=${(page - 1) * 20}&sort=added&filter=all`);
		const rows = (data.results || []).filter(r => !r.is4k && validType(r.type) && validId(r.media?.tmdbId));
		const items = [];
		// Small batches and a bounded metadata cache avoid a burst of upstream detail calls.
		for (let offset = 0; offset < rows.length; offset += 4) {
			items.push(...await Promise.all(rows.slice(offset, offset + 4).map(async r => {
				const key = identify(r.type, r.media.tmdbId);
				let cached = metadata.get(key);
				if (!cached || Date.now() - cached.time > 3600000) {
					try {
						const item = mediaView(await call('/' + key), r.type);
						cached = { item, time: Date.now() };
						if (metadata.size >= 200) metadata.delete(metadata.keys().next().value);
						metadata.set(key, cached);
					} catch { cached = { item: { title: `${r.type === 'tv' ? 'TV show' : 'Film'} #${r.media.tmdbId}` } }; }
				}
				const item = mediaView({ id: r.media.tmdbId, title: cached.item.title, posterPath: cached.item.poster, mediaInfo: r.media }, r.type);
				const requestLabel = { 1: 'Awaiting approval', 2: 'Requested', 3: 'Declined', 4: 'Needs attention', 5: 'Available' }[r.status];
				return { ...item, requestId: r.id, statusLabel: r.media.status === 5 ? 'Available' : requestLabel || item.statusLabel,
					created: r.createdAt, requestedSeasons: (r.seasons || []).map(s => s.seasonNumber).filter(Number.isInteger) };
			})));
		}
		const total = Number(data.pageInfo?.total);
		return {
			page, pages: Math.min(data.pageInfo?.pages || 1, 100),
			total: Number.isFinite(total) && total >= 0 ? total : null,
			items: await enrich(items)
		};
	}
	async function request(body, viewer) {
		if (!body || Object.keys(body).some(k => !['type', 'id', 'seasons'].includes(k))) throw fail('Invalid request fields.');
		const key = identify(body.type, body.id);
		// Serialize a title so simultaneous guests cannot create duplicate requests.
		while (locks.has(key)) await locks.get(key).catch(() => {});
		const pending = (async () => {
			const item = await details(body.type, body.id);
			let seasons;
			if (body.type === 'tv') {
				if (!Array.isArray(body.seasons) || !body.seasons.length || body.seasons.length > 100 || body.seasons.some(n => !Number.isInteger(n) || !item.seasons.some(s => s.number === n))) throw fail('Select valid seasons to request.');
				seasons = [...new Set(body.seasons)].filter(n => item.seasons.some(s => s.number === n && s.requestable));
				if (!seasons.length) return { item, created: false, message: 'Those seasons are already tracked or cannot be requested with the current Seerr settings.' };
			} else if (!item.requestable) return { item, created: false, message: `This film is already tracked: ${item.statusLabel.toLowerCase()}.` };
			const service = config()[body.type === 'movie' ? 'radarr' : 'sonarr'];
			if (!service || !Number.isInteger(service.serverId) || !Number.isInteger(service.profileId) || !service.rootFolder) throw fail('The request service needs configuration.', 503);
			const result = await call('/request', { mediaType: body.type, mediaId: Number(body.id), is4k: false, ...service, ...(seasons ? { seasons } : {}) });
			const statusLabel = { 1: 'Awaiting approval', 2: 'Requested', 3: 'Declined', 4: 'Needs attention', 5: 'Available' }[result.status] || 'Requested';
			audit('media_request', viewer, { title: item.title, mediaType: body.type, mediaId: Number(body.id), seasons: seasons || [], state: statusLabel.toLowerCase() });
			// Status comes from Seerr; do not claim a download has started when it is only queued.
			return { created: true, item: { ...item, statusLabel },
				message: result.status === 1 ? 'Added to the list, awaiting approval.' : [3, 4].includes(result.status) ? 'Saved, but this title needs attention from the host.' : 'Added to the list. We’ll look for a suitable release and make it available here when it’s ready.' };
		})();
		locks.set(key, pending);
		try { return await pending; } finally { if (locks.get(key) === pending) locks.delete(key); }
	}
	// UK TV chart rows (BARB / Thinkbox). The chart matcher keeps raw genre ids
	// out of the viewed item, so verify the RAW TMDB ids from the detail payload
	// here: canonical genres cannot express News/Talk/Reality/Soap. A title that
	// no longer exists upstream is dropped rather than shown as a ghost.
	const chartGenres = new Map();
	async function chartGenreIds(id) {
		const key = 'tv/' + id;
		const saved = chartGenres.get(key);
		if (saved && Date.now() - saved.time < 86400000) return saved.value;
		try {
			const data = await call('/' + key);
			const value = Array.isArray(data?.genreIds)
				? data.genreIds.map(Number).filter(Number.isInteger)
				: (data?.genres || []).map(genre => Number(genre?.id)).filter(Number.isInteger);
			chartGenres.set(key, { value, time:Date.now() });
			if (chartGenres.size > 200) chartGenres.delete(chartGenres.keys().next().value);
			return value;
		} catch {
			chartGenres.set(key, { value:null, time:Date.now() });
			return null;
		}
	}
	async function chartFromTrending() {
		const row = await trending.trending('uk-tv');
		const candidates = (row?.items || []).filter(item => item && item.type === 'tv' && Number.isInteger(item.id) && item.id > 0);
		const verified = [];
		for (let offset = 0; offset < candidates.length && verified.length < 20; offset += 4) {
			const batch = await Promise.all(candidates.slice(offset, offset + 4).map(async item => {
				if (Array.isArray(item.genreIds) && item.genreIds.length) return item;
				const genreIds = await chartGenreIds(item.id);
				return genreIds === null ? null : { ...item, genreIds };
			}));
			for (const item of batch) if (item) verified.push(item);
		}
		return ukTvChartRows(verified);
	}
	// Tests and other hosts may inject a chart source; production reads the
	// BARB/Thinkbox chart through the trending service.
	const chartRows = typeof chartSource === 'function' ? chartSource : chartFromTrending;
	// Registry rails owned by other feeds. Closures resolve after construction;
	// a rail whose source is unavailable is omitted from the listing, not faked.
	const rails = {
		trending: async () => ({ items: (await trending.trending('week-tv'))?.items || [] }),
		netflixTop10: async () => ({ items: (await trending.trending('netflix-tv'))?.items || [] }),
		newThisWeek: async filters => ({ items: ((await feeds.newThisWeek(null, filters)).sections.find(section => section.id === 'all') || {}).items || [] }),
		ukTvCharts: async () => ({ items: await chartRows() })
	};
	const feeds = createDiscoveryFeeds({ call, view:mediaView, enrich, library, origins:originCountries, ukOrigin:ukTvOrigin, rails, chartUkTv:chartRows, publicCache: discoverCache ? { read: publicRead, generation: () => discoverCache.generation() } : null });
	// Finite, real Discover-landing warm set: default mixed browse, films and
	// series popular, the five provider rails and the fixed new-release shelves.
	// Never a Cartesian product of provider x type x genre x sort x page.
	function discoverWarmers() {
		if (!discoverCache) return [];
		const rows = [['all', 'popular'], ['movie', 'popular'], ['tv', 'popular']].map(([type, sort]) => ({
			key: stableQueryKey('browse', { type, sort, page: 1, exclude: 0 }),
			load: () => browseRaw('', 1, type, sort, false)
		}));
		return [...rows, ...feeds.discoverWarmers()];
	}
	function startDiscoverCache() {
		if (!discoverCache) return null;
		return discoverCache.start(discoverWarmers());
	}
	const trending = createTrending({ call, view: mediaView, enrich,
		cachePath: trendingCachePath,
		// A URL/key change starts a new public chart generation; the fingerprint
		// is one-way and never written to the response or logs.
		sourceKey: () => { const c = config(); return c ? String(c.url || '') + '\u0000' + String(c.key || '') : ''; } });
	// Default first-screen chart rows only. The caller runs this on a clock and
	// backs off while playback is active; each row is refreshed sequentially.
	async function warmTrending({ isBusy } = {}) {
		const group = trendingGroups.find(entry => entry.id === 'highlights');
		return trending.preload(group ? group.rows : [], { max: 6, ...(typeof isBusy === 'function' ? { isBusy } : {}) });
	}
	return { browse, details, requests, request, channelSearch:async query=>(await call('/search?query='+encodeURIComponent(query)+'&page=1')).results||[], catalogueMetadata:(type,id)=>call('/'+identify(type,id)), ...feeds, ...trending, warmTrending, discoverCache, startDiscoverCache, discoverWarmers };
}

export function installSeerr(app, { configPath, audit, enrich, library, discoverCache = null, discoverCachePath, discoverBusy = null }) {
	const config = () => { try { return JSON.parse(readFileSync(configPath, 'utf8')); } catch { return null; } };
	// Only a SHA-256 of this source identity is persisted, never the URL or key.
	const cache = discoverCache || (discoverCachePath ? createDiscoverCache({
		file: discoverCachePath,
		schema: DISCOVER_CACHE_SCHEMA,
		sourceKey: () => { const c = config(); return c ? String(c.url || '') + '\u0000' + String(c.key || '') : ''; },
		isBusy: typeof discoverBusy === 'function' ? discoverBusy : undefined
	}) : null);
	const service = createSeerr({ config, audit, enrich, library, trendingCachePath:process.env.TRENDING_CACHE_PATH || '/auth/trending-cache.json', discoverCache: cache });
	app.use('/api/discover', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
	// Optional filters travel with the request, never a server-global toggle:
	// the feed is shared and cached across viewers and devices.
	const filters = query => ({ minRating:query.minRating, docLanguage:query.docLanguage, strictLanguage:query.strictLanguage });
	app.get('/api/discover', async (req, res) => res.json(req.query.genre ? await service.category(req.query.genre, req.query.type || 'movie', Number(req.query.page || 1), req.query.sort || 'popular', req.query.excludeDocumentaries === 'true', filters(req.query)) : await service.browse(req.query.q || '', Number(req.query.page || 1), req.query.type || 'all', req.query.sort || 'popular', req.query.excludeDocumentaries === 'true', filters(req.query))));
	// Registry: the ordered category ids, a 4-rail page with an opaque cursor,
	// and one paged category for a See-all landing. Additive to /api/discover.
	app.get('/api/discover/categories', (req, res) => res.json(service.categoryRegistry()));
	app.get('/api/discover/category', async (req, res) => {
		if (req.query.id) return res.json(await service.categoryPage(req.query.id, { page:req.query.page, ...filters(req.query) }));
		const excludeIds = Array.isArray(req.query.excludeIds) ? req.query.excludeIds : String(req.query.excludeIds || '').split(',').filter(Boolean).slice(0, 200);
		res.json(await service.registryPage({ cursor:req.query.cursor, page:req.query.page, excludeIds, ...filters(req.query) }));
	});
	app.get('/api/discover/trending', (req,res)=>res.json({groups:trendingGroups,note:trendingNote}));
	app.get('/api/discover/trending/:key', async(req,res)=>res.json(await service.trending(req.params.key)));
	app.get('/api/discover/options', (req, res) => res.json({ providers, interests, region:'GB', note:providerNote }));
	app.get('/api/discover/new-this-week', async (req, res) => res.json(await service.newThisWeek(req.query.provider ? Number(req.query.provider) : null, filters(req.query))));
	app.get('/api/discover/provider/:id', async (req, res) => res.json(await service.provider(req.params.id, req.query.type || 'all', Number(req.query.page || 1), {genre:req.query.genre||'',sort:req.query.sort||'release',...filters(req.query)})));
	app.post('/api/discover/for-you', async (req, res) => {
		if (!req.is('application/json') || !req.get('origin') || ![req.jserverOrigin, process.env.PUBLIC_ORIGIN].includes(req.get('origin'))) return res.sendStatus(403);
		res.json(await service.forYou(req.body));
	});
	app.get('/api/discover/requests', async (req, res) => res.json(await service.requests(Number(req.query.page || 1))));
	app.get('/api/discover/:type/:id', async (req, res) => res.json(await service.details(req.params.type, req.params.id)));
	app.post('/api/discover/request', async (req, res) => {
		if (!req.is('application/json') || !req.headers.origin || ![req.jserverOrigin, process.env.PUBLIC_ORIGIN].includes(req.headers.origin)) return res.status(403).json({ error: 'Requests must be made from jServer.' });
		res.json(await service.request(req.body, req.jserverViewer));
	});
	app.get('/discover', (req, res) => res.sendFile(fileURLToPath(new URL('./public/discover.html', import.meta.url))));
	return service;
}
