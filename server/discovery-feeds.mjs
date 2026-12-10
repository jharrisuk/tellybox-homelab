import { stableQueryKey } from './discover-cache.mjs';
import { ratingSource } from './vod-metadata.mjs';

const fail = message => Object.assign(new Error(message), { status: 400 });

// --- Discover filters (0.26.125, opt-in) -----------------------------------
// Every filter below is off when the caller omits it: an unfiltered call must
// behave exactly as it did before this release, including its cache key.
export const RATING_QUANTUM = 0.5;
export const RATING_VOTE_FLOOR = 25;
export const UK_TV_MIN_RATING = 7;
export const UK_TV_VOTE_FLOOR = 50;
// Raw TMDB genre ids. canonical()/genreNames() drop these names entirely, so a
// string predicate such as !genres.includes('News') can never fire (TV-UX 8.1).
export const ukTvExcludedGenres = [10763, 10767, 10764, 10766];
// Documentaries keep their own rail; they are not UK TV (spec 8.2 / decision D5).
export const ukTvDocumentaryGenre = 99;
export const ukTvSubLabel = 'British series · no news';
// One See-all page: the paged category landing (`/api/discover/category?id=…`)
// returns up to this many items per page, with no post-pagination slicing. The
// home rail is a separate, smaller presentation cap (12) applied where the row
// is built, not here.
export const SEE_ALL_PAGE_SIZE = 30;

export function quantiseRating(value) {
	if (value === undefined || value === null || value === '') return 0;
	const number = Number(value);
	if (!Number.isFinite(number) || number < 0 || number > 10) throw fail('Choose a minimum rating between 0 and 10.');
	return Math.round(number / RATING_QUANTUM) * RATING_QUANTUM;
}

// Optional request filters: absent/empty input is today's unfiltered behaviour.
export function discoverFilters(input = {}) {
	const minRating = quantiseRating(input.minRating);
	const raw = input.docLanguage;
	const docLanguage = raw === undefined || raw === null || raw === '' ? '' : String(raw).trim().toLowerCase();
	if (docLanguage && !/^[a-z]{2}$/.test(docLanguage)) throw fail('Choose a valid two-letter language.');
	const strictLanguage = input.strictLanguage === true || input.strictLanguage === 'true';
	return { minRating, docLanguage, strictLanguage };
}

// Defaulting the argument keeps every key builder safe when a caller omits
// filters; a missing object must mean "no filters", never a TypeError.
export function filterFields(filters = {}) {
	const key = {};
	if (filters.minRating > 0) key.minRating = filters.minRating;
	// `docLanguage`/`strictLanguage` are documentaries-only: the documentaries
	// genre rail adds them to its own key; every other rail's key omits them so
	// a non-documentary rail is never cached or served under a language variant.
	return key;
}

function filterParams(filters) {
	const params = {};
	if (filters.minRating > 0) {
		params.voteAverageGte = String(filters.minRating);
		params.voteCountGte = String(RATING_VOTE_FLOOR);
	}
	// `docLanguage` (and its `language` pushdown) is documentaries-only and is
	// added by the documentaries genre rail, never by this shared builder.
	return params;
}

// Pushdown first, safety net second: the upstream query carries the filter, so
// pages stay honest; the post-filter only protects enriched/local items.
export function filteredQuery(order = {}, filters) {
	const query = { ...filterParams(filters), ...order };
	if (filters.minRating > 0) {
		query.voteCountGte = String(Math.max(RATING_VOTE_FLOOR, Number(query.voteCountGte) || 0));
	}
	return query;
}

// The canonical rating for a Discover item. This is the same single normaliser
// as `vod-metadata.normalizeRating` (delegating to `ratingSource`), so both
// agree on precedence (TMDB -> IMDb -> Trakt -> Rotten Tomatoes) and 0-10
// scaling. It returns the scaled value plus the winning source's vote count, so
// a caller can apply its own vote floor (`ratingAllows` uses 25, the UK-TV rail
// uses 50). A Rotten Tomatoes entry with no vote count reports 0 votes and is
// dropped by any floor; a source-less entry is unknown (null).
export function canonicalRating(item) {
	return ratingSource(item?.ratings);
}

export function ratingAllows(item, minRating, voteFloor = RATING_VOTE_FLOOR) {
	if (!minRating) return true;
	const rating = canonicalRating(item);
	return Boolean(rating && rating.value >= minRating && rating.votes >= voteFloor);
}

// Unknown language is kept unless the caller explicitly asks for strict
// filtering: a whole rail disappearing because metadata is missing is worse
// than one extra title.
export function languageAllows(item, docLanguage, strict = false) {
	if (!docLanguage) return true;
	const value = typeof item?.originalLanguage === 'string' ? item.originalLanguage.toLowerCase() : '';
	if (!value) return !strict;
	return value === docLanguage;
}

// UK TV country gate. TV discover results carry originCountry, so the check is
// free; a co-production passes when GB is present. When origin_country is empty
// fall back to a UK-network intersection from the detail payload (spec 8.2).
export const ukTvNetworks = ['bbcone', 'bbctwo', 'itv1', 'itv2', 'itv3', 'itv4', 'itvbe', 'channel4', 'channel5', 'skyatlantic', 'skymax', 'dave', 'ualibi', 'alibi', 'gold', 'drama', 'really', 'yesterday', 'w', 'e4', 'more4', 'film4', '5star', '5usa', '5action', 'skywitness', 'skyhistory', 'skynature', 'skycrime', 'skycomedy', 'skyarts', 'skyone'];
const networkKey = value => String(value || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

export function ukTvOriginAllows(item, origin = null) {
	const countries = Array.isArray(item?.originCountry) ? item.originCountry : (origin?.countries || []);
	if (countries.includes('GB')) return true;
	if (countries.length) return false;
	// Unknown metadata is kept rather than wiping the rail; an unverified
	// detail lookup is treated the same way.
	if (!origin || origin.checked === false) return true;
	return (origin.networks || []).some(name => ukTvNetworks.includes(networkKey(name)));
}

export function ukTvGenreAllows(item) {
	const ids = Array.isArray(item?.genreIds) ? item.genreIds : [];
	return !ids.some(id => id === ukTvDocumentaryGenre || ukTvExcludedGenres.includes(id));
}

// --- UK TV chart eligibility (raw TMDB ids, not canonical names) -----------
export function ukTvChartRows(rows) {
	if (!Array.isArray(rows)) return [];
	const allowed = [];
	for (const row of rows) {
		// A chart ghost (id null / "Find this title") cannot be verified for
		// genre, country or rating, so it is dropped rather than shown.
		if (!row || row.type !== 'tv' || !Number.isInteger(row.id) || row.id <= 0) continue;
		const ids = [
			...(Array.isArray(row.genreIds) ? row.genreIds : []),
			...(Array.isArray(row.genres) ? row.genres.map(genre => typeof genre === 'number' ? genre : Number(genre?.id)) : [])
		].filter(Number.isInteger);
		if (ids.some(id => id === ukTvDocumentaryGenre || ukTvExcludedGenres.includes(id))) continue;
		const rating = canonicalRating(row);
		if (rating && !(rating.value >= UK_TV_MIN_RATING && rating.votes >= UK_TV_VOTE_FLOOR)) continue;
		allowed.push(row);
	}
	return allowed;
}

// --- Discover ordering ------------------------------------------------------
export function discoveryOrder(type, sort = 'popular') {
	if (!['popular', 'rating', 'release'].includes(sort)) throw fail('Choose a valid sort order.');
	if (sort === 'popular') return { sortBy:'popularity.desc' };
	if (!['movie', 'tv'].includes(type)) throw fail('Choose films or TV shows to sort.');
	if (sort === 'rating') return { sortBy:'vote_average.desc', voteCountGte:'50' };
	return { sortBy:type === 'movie' ? 'primary_release_date.desc' : 'first_air_date.desc',
		[type === 'movie' ? 'primaryReleaseDateLte' : 'firstAirDateLte']:new Date().toISOString().slice(0,10) };
}
export const interests = ['Documentary', 'Crime', 'Comedy', 'Drama', 'Action', 'Adventure', 'Science Fiction', 'Fantasy', 'Family', 'Animation', 'History', 'Mystery', 'Thriller', 'Horror', 'Romance', 'Music'];
const ids = { 99:'Documentary', 80:'Crime', 35:'Comedy', 18:'Drama', 28:'Action', 12:'Adventure', 878:'Science Fiction', 14:'Fantasy', 10751:'Family', 16:'Animation', 36:'History', 9648:'Mystery', 53:'Thriller', 27:'Horror', 10749:'Romance', 10402:'Music', 10759:'Action', 10765:'Science Fiction', 10768:'History' };
const tvIds = { Action:10759, Adventure:10759, 'Science Fiction':10765, Fantasy:10765, History:10768 };
export const providers = [{ id:8, name:'Netflix' }, { id:350, name:'Apple TV' }, { id:337, name:'Disney+' }, { id:9, name:'Prime Video' }, { id:531, name:'Paramount+' }];
export const providerNote = 'UK catalogue, newest film releases and series premieres first. Dates are original releases, not dates added to the service; returning seasons may not appear here.';
export const ukServiceProviders = [{ id:38, name:'BBC iPlayer' }, { id:41, name:'ITVX' }, { id:103, name:'Channel 4' }, { id:333, name:'5' }, { id:39, name:'Now' }];
const DAY = 86400000;
const releaseWindow = (days = 7) => {
	const until = new Date().toISOString().slice(0, 10);
	const since = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
	return { since, until };
};
export function genreNames(item) {
	return [...new Set([...(item.genreIds || []).flatMap(id => id === 10759 ? ['Action', 'Adventure'] : id === 10765 ? ['Science Fiction', 'Fantasy'] : [ids[id]]), ...(item.genres || []).flatMap(g => { const name = typeof g === 'string' ? g : g.name; return /action & adventure/i.test(name) ? ['Action', 'Adventure'] : /sci-fi & fantasy/i.test(name) ? ['Science Fiction', 'Fantasy'] : [name]; })].map(canonical).filter(Boolean))];
}
export function canonical(value) {
	const aliases = { documentaries:'Documentary', 'sci-fi':'Science Fiction', 'sci-fi & fantasy':'Science Fiction', 'science-fiction':'Science Fiction', 'action & adventure':'Action', 'war & politics':'History', kids:'Family' };
	return typeof value === 'string' ? aliases[value.toLowerCase()] || interests.find(g => g.toLowerCase() === value.toLowerCase()) || null : null;
}
export function preferences(body) {
	if (!body || typeof body !== 'object' || !Array.isArray(body.genres) || body.genres.length > 40 || !Array.isArray(body.exclude) || body.exclude.length > 300) throw fail('Choose a few interests or like some titles first.');
	const weights = new Map();
	for (const entry of body.genres) {
		const name = canonical(entry?.name), weight = entry?.weight;
		if (!name || !Number.isInteger(weight) || weight < -50 || weight > 50) throw fail('Invalid recommendation preferences.');
		weights.set(name, Math.max(-50, Math.min(50, (weights.get(name) || 0) + weight)));
	}
	if (body.exclude.some(id => typeof id !== 'string' || !/^(?:[a-f0-9-]{32,36}|tmdb:(?:movie|tv):[1-9][0-9]{0,9})$/i.test(id))) throw fail('Invalid watched-title list.');
	return { weights, exclude: new Set(body.exclude) };
}
export function rank(items, taste) {
	const seen = new Set(), rows = [];
	for (const item of items) {
		const key = 'tmdb:' + item.type + ':' + item.id;
		if (seen.has(key) || taste.exclude.has(key) || (item.watchId && taste.exclude.has(item.watchId))) continue;
		seen.add(key);
		const matches = (item.genres || []).map(name => ({ name, weight: taste.weights.get(canonical(name)) || 0 })).sort((a,b) => b.weight-a.weight);
		const score = matches.reduce((sum, genre) => sum+genre.weight, 0);
		if (score <= 0) continue;
		rows.push({ ...item, reason:'Because you like ' + matches[0].name.toLowerCase(), score });
	}
	// A single five-star vote should not outrank a well-established favourite.
	const confidence = item => { const rating=item.ratings?.[0]; if(!rating)return 0; const votes=rating.votes || 0; return ((rating.value / (rating.max || 10) * 10) * votes + 6 * 50) / (votes + 50); };
	return rows.sort((a,b) => b.score-a.score || confidence(b)-confidence(a));
}
// The registry is an ordered, finite list. Order is the Discover order; the
// Home tail draws from the same list, so a viewer never sees a repeat rail.
// Genre rails carry raw TMDB genre ids because canonical() has no entry for the
// long-tail names (Reality, for example) - the id is the source of truth.
/** Items a registry rail may carry. Home and Discover render 12 at a time and reveal the
 * rest as focus reaches the end, so one request still serves the whole rail. */
export const REGISTRY_RAIL_ITEMS = 30;

export function registryDefinitions() {
	return [
		{ id:'trending', title:'Trending this week', kind:'rows' },
		{ id:'newThisWeek', title:'New on Tellybox', kind:'rows' },
		{ id:'netflixTop10', title:'Top 10 in the UK', kind:'rows' },
		{ id:'providerNetflix', title:'Netflix', kind:'provider', provider:8 },
		{ id:'providerDisney', title:'Disney+', kind:'provider', provider:337 },
		{ id:'providerApple', title:'Apple TV', kind:'provider', provider:350 },
		{ id:'providerPrime', title:'Prime Video', kind:'provider', provider:9 },
		{ id:'providerParamount', title:'Paramount+', kind:'provider', provider:531 },
		{ id:'ukTv', title:'UK TV', subLabel:ukTvSubLabel, kind:'ukTv' },
		{ id:'documentaries', title:'Documentaries', kind:'genre', genre:'Documentary', genreId:99, type:'movie' },
		{ id:'ukTvCharts', title:'Popular on UK TV', kind:'rows' },
		{ id:'filmsAction', title:'Action & adventure films', kind:'genre', genre:'Action', genreId:28, type:'movie' },
		{ id:'filmsComedy', title:'Comedy films', kind:'genre', genre:'Comedy', genreId:35, type:'movie' },
		{ id:'filmsDrama', title:'Drama films', kind:'genre', genre:'Drama', genreId:18, type:'movie' },
		{ id:'filmsThriller', title:'Thrillers', kind:'genre', genre:'Thriller', genreId:53, type:'movie' },
		{ id:'filmsFamily', title:'Family films', kind:'genre', genre:'Family', genreId:10751, type:'movie' },
		{ id:'seriesCrime', title:'Crime series', kind:'genre', genre:'Crime', genreId:80, type:'tv' },
		{ id:'seriesComedy', title:'Comedy series', kind:'genre', genre:'Comedy', genreId:35, type:'tv' },
		{ id:'seriesDrama', title:'Drama series', kind:'genre', genre:'Drama', genreId:18, type:'tv' },
		{ id:'highRated', title:'Highly rated', subLabel:'Rated 7.5 and above', kind:'highRated' },
		{ id:'seriesSciFi', title:'Sci-fi & fantasy series', kind:'genre', genre:'Science Fiction', genreId:10765, type:'tv' },
		{ id:'filmsRomance', title:'Romance films', kind:'genre', genre:'Romance', genreId:10749, type:'movie' },
		{ id:'filmsHorror', title:'Horror films', kind:'genre', genre:'Horror', genreId:27, type:'movie' },
		{ id:'filmsAnimation', title:'Animated films', kind:'genre', genre:'Animation', genreId:16, type:'movie' },
		{ id:'seriesHistory', title:'History series', kind:'genre', genre:'History', genreId:10768, type:'tv' },
		{ id:'seriesReality', title:'Reality series', kind:'genre', genre:'Reality', genreId:10764, type:'tv' }
	];
}

export function createDiscoveryFeeds({ call, view, enrich, library = async () => [], publicCache = null, origins = null, ukOrigin = null, rails = null, chartUkTv = null }) {
	const cache = new Map(); let running = 0; const waiters = [];
	// Without a public cache this is the historical behavior: load and enrich
	// per request. With one, sanitized catalogue metadata is shared, while
	// enrichment/availability is still recomputed for every response.
	const live = async (_key, loader) => {
		const data = await loader();
		return { ...data, items: await enrich(data.items || []) };
	};
	const read = publicCache?.read || live;
	// Strict language filtering needs originalLanguage on every item; a cache
	// hit may predate that field, so strict callers read live instead of
	// dropping a whole rail of "unknown" rows.
	const reader = filters => filters.strictLanguage ? live : read;
	// Scope the short-lived raw upstream cache by public source generation, so a
	// dynamic Seerr/config switch can never replay the previous source's rows.
	const generation = () => { try { return publicCache?.generation?.() || ''; } catch { return ''; } };
	async function cached(route) {
		const routeKey = generation() + '\u0000' + route;
		const saved = cache.get(routeKey); if (saved && saved.expires > Date.now()) return saved.promise;
		const promise = (async () => {
			if (running >= 3) await new Promise(resolve => waiters.push(resolve)); else running++;
			try { return await call(route); } finally { const next = waiters.shift(); if (next) next(); else running--; }
		})();
		if (cache.size >= 100) cache.delete(cache.keys().next().value);
		cache.set(routeKey, { expires:Date.now()+180000, promise });
		try { return await promise; } catch (error) { cache.delete(routeKey); throw error; }
	}
	async function catalogue(type, filters) {
		const data = await cached('/discover/' + (type === 'movie' ? 'movies' : 'tv') + '?' + new URLSearchParams(filters));
		return { page:data.page || 1, pages:Math.min(20, data.totalPages || 1), items:(data.results || []).filter(i => !i.adult).map(i => view(i, type)) };
	}
	async function genreRail(genre, genreId, type, page, sort, excludeDocumentaries, filter) {
		const filters = discoverFilters(filter);
		if (!genre || !['movie','tv'].includes(type) || !Number.isInteger(page) || page < 1 || page > 20) throw fail('Choose a valid category.');
		if (genre === 'Documentary' && excludeDocumentaries) throw fail('Choose documentaries or other genres.');
		// `docLanguage` is a documentaries-only filter: it scopes the
		// documentaries genre rail (and its See-all), never any other category.
		// Other genres accept the parameter but ignore it entirely.
		const documentary = genre === 'Documentary';
		const docLanguage = documentary ? filters.docLanguage : '';
		const strictLanguage = documentary && filters.strictLanguage;
		const scoped = { ...filters, docLanguage, strictLanguage };
		// The key is date-independent; discoveryOrder adds the runtime release
		// ceiling inside the loader so yesterday's snapshot stays reusable.
		const key = stableQueryKey('category', { genre, type, page, sort, exclude: excludeDocumentaries ? 1 : 0, ...filterFields(filters), ...(docLanguage ? { lang: docLanguage } : {}), ...(strictLanguage ? { strict: 1 } : {}) });
		const load = async () => {
			let cursor = page;
			for (let attempt = 0; attempt < 3; attempt++) {
				const query = { ...filteredQuery(discoveryOrder(type, sort), filters) };
				if (docLanguage) query.language = docLanguage;
				const result = await catalogue(type, { page:String(cursor), genre:String(genreId), ...query });
				const items = result.items
					.filter(item => !excludeDocumentaries || !item.genres.includes('Documentary'))
					.filter(item => ratingAllows(item, filters.minRating) && (docLanguage ? languageAllows(item, docLanguage, strictLanguage) : true));
				if (items.length || !excludeDocumentaries || cursor >= result.pages || attempt === 2) return { ...result, page:cursor, items };
				cursor++;
			}
		};
		return reader(scoped)(key, load);
	}
	async function category(name, type = 'movie', page = 1, sort = 'popular', excludeDocumentaries = false, filter = {}) {
		const genre = canonical(name);
		if (!genre) throw fail('Choose a valid category.');
		const genreId = type === 'tv' && tvIds[genre] || Number(Object.keys(ids).find(id => ids[id] === genre));
		return genreRail(genre, genreId, type, page, sort, excludeDocumentaries, filter);
	}
	// Raw provider rail read. The public cache stores only allowlisted catalogue
	// metadata plus provider/note/page attribution; availability is recomposed.
	function providerKey(id, type, page, genre, sort, filters) {
		return stableQueryKey('provider', { id, type, page, sort, genre:genre || '', region:'GB', ...filterFields(filters) });
	}
	async function providerRaw(id, type, page, {genre:name='',sort='release'} = {}, filter = {}) {
		const filters = discoverFilters(filter);
		const provider = providers.find(p => p.id === Number(id));
		const genre=name?canonical(name):null;
		const today = new Date().toISOString().slice(0,10);
		const groups = await Promise.all((type === 'all' ? ['movie','tv'] : [type]).map(t => {
			const genreId=genre&&(t==='tv'&&tvIds[genre]||Number(Object.keys(ids).find(id=>ids[id]===genre)));
			return catalogue(t,{page:String(page),watchRegion:'GB',watchProviders:String(provider.id),...(genreId?{genre:String(genreId)}:{}),...filteredQuery(discoveryOrder(t,sort),filters),[t==='movie'?'primaryReleaseDateLte':'firstAirDateLte']:today});
		}));
		const seen = new Set();
		const items = groups.flatMap(g => g.items).filter(i => i.date && i.date <= today)
			.filter(i => ratingAllows(i, filters.minRating))
			.filter(i => { const key=i.type+':'+i.id; if(seen.has(key)) return false; seen.add(key); return true; });
		if(type==='all')items.sort((a,b)=>b.date.localeCompare(a.date));
		return { provider, note:providerNote, page, pages:Math.max(...groups.map(g => g.pages)), region:'GB', items };
	}
	async function provider(id, type = 'all', page = 1, options = {}) {
		const filters = discoverFilters(options);
		const provider = providers.find(p => p.id === Number(id));
		if (!provider || !['all','movie','tv'].includes(type) || !Number.isInteger(page) || page<1 || page>20) throw fail('Choose a valid streaming service.');
		const name = options.genre || '', sort = options.sort || 'release';
		const genre=name?canonical(name):null;
		if(name&&!genre)throw fail('Choose a valid category.');
		if(!['release','rating','popular'].includes(sort)||type==='all'&&sort!=='release')throw fail('Choose films or TV shows and a valid sort order.');
		return reader(filters)(providerKey(provider.id, type, page, genre, sort, filters), () => providerRaw(provider.id, type, page, { genre:name, sort }, filters));
	}
	// One provider See-all page: a stable 30-item window over the merged,
	// date-sorted movie + TV catalogue. A provider category that merges films
	// and series must never return more than the contracted 30 items, and must
	// not repeat or omit titles across pages.
	async function providerPage(id, page, options = {}) {
		const filters = discoverFilters(options);
		const provider = providers.find(p => p.id === Number(id));
		const name = options.genre || '', sort = options.sort || 'release';
		const genre = name ? canonical(name) : null;
		if (!provider) throw fail('Choose a valid streaming service.');
		if (name && !genre) throw fail('Choose a valid category.');
		if (!['release', 'rating', 'popular'].includes(sort)) throw fail('Choose films or TV shows and a valid sort order.');
		if (!Number.isInteger(page) || page < 1 || page > 20) throw fail('Choose a valid page.');
		const today = new Date().toISOString().slice(0, 10);
		const start = (page - 1) * SEE_ALL_PAGE_SIZE;
		const end = start + SEE_ALL_PAGE_SIZE;
		const seen = new Set();
		const collected = [];
		let upstreamPage = 1, upstreamPages = 1, observed = SEE_ALL_PAGE_SIZE, exhausted = false;
		while (collected.length < end) {
			const groups = await Promise.all(['movie', 'tv'].map(t => {
				const genreId = genre && (t === 'tv' && tvIds[genre] || Number(Object.keys(ids).find(key => ids[key] === genre)));
				return catalogue(t, { page:String(upstreamPage), watchRegion:'GB', watchProviders:String(provider.id), ...(genreId ? { genre:String(genreId) } : {}), ...filteredQuery(discoveryOrder(t, sort), filters), [t === 'movie' ? 'primaryReleaseDateLte' : 'firstAirDateLte']:today });
			}));
			upstreamPages = Math.max(...groups.map(g => g.pages));
			if (upstreamPage === 1) observed = groups.reduce((sum, g) => sum + g.items.length, 0);
			const merged = groups.flatMap(g => g.items)
				.filter(i => i.date && i.date <= today)
				.filter(i => ratingAllows(i, filters.minRating))
				.filter(i => { const key = i.type + ':' + i.id; if (seen.has(key)) return false; seen.add(key); return true; });
			collected.push(...merged);
			if (upstreamPage >= upstreamPages || !merged.length) { exhausted = upstreamPage >= upstreamPages; break; }
			upstreamPage++;
		}
		collected.sort((a, b) => b.date.localeCompare(a.date));
		const pages = exhausted
			? Math.max(1, Math.ceil(collected.length / SEE_ALL_PAGE_SIZE))
			: Math.max(page, Math.ceil(upstreamPages * observed / SEE_ALL_PAGE_SIZE));
		return { provider, note: providerNote, page, pages, region:'GB', items: collected.slice(start, end) };
	}
	// New releases in a rolling window. Each shelf is a separate public-cache
	// entry, so one slow service cannot block the others and the daily warmer
	// can preload the whole landing page.
	function mix(groups) {
		const rows = [];
		for (let index = 0; groups.some(group => index < group.length); index++) {
			for (const group of groups) if (index < group.length) rows.push(group[index]);
		}
		return rows;
	}
	async function mapLimit(items, limit, worker) {
		const results = new Array(items.length);
		let cursor = 0;
		const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (cursor < items.length) {
				const index = cursor++;
				try { results[index] = await worker(items[index], index); }
				catch { results[index] = null; }
			}
		});
		await Promise.all(runners);
		return results.filter(Boolean);
	}
	function newWeekDefinitions() {
		const others = providers.filter(provider => provider.id !== 8).map(provider => ({
			id:'service-' + provider.id,
			title:'New on ' + provider.name,
			note:'New releases on ' + provider.name + ' in the UK. Dates are original releases, not the date added to the service.',
			days:7, sort:'popular', providers:[provider.id]
		}));
		return [
			{ id:'all', title:'New this week', note:'Popular films and series released in the last seven days.', days:7, sort:'popular', providers:[] },
			{ id:'top', title:'Top rated this week', note:'The best-rated new releases this week, with at least 10 TMDB votes.', days:7, sort:'rating', votes:10, providers:[] },
			{ id:'netflix', title:'New on Netflix', note:'New releases on Netflix in the UK. Dates are original releases, not the date added to Netflix.', days:7, sort:'popular', providers:[8] },
			{ id:'uk-titles', title:'New UK titles', note:'British films and series released this week, based on TMDB production country.', days:7, uk:true },
			{ id:'uk-services', title:'New on UK services', note:'New releases on BBC iPlayer, ITVX, Channel 4, 5 and Now.', days:7, sort:'popular', providers:ukServiceProviders.map(provider => provider.id) },
			...others
		];
	}
	function newReleaseQuery(def, filter = {}) {
		const filters = discoverFilters(filter);
		const providerIds = def.providers || [];
		const provider = providerIds.length === 1
			? providers.find(entry => entry.id === providerIds[0]) || ukServiceProviders.find(entry => entry.id === providerIds[0]) || null
			: null;
		const key = stableQueryKey('new-week', {
			section:def.id, providers:providerIds.join(','), days:def.days || 7,
			sort:def.sort || 'popular', votes:def.votes || 0, ...filterFields(filters)
		});
		const load = async () => {
			const { since, until } = releaseWindow(def.days || 7);
			const groups = await Promise.all(['movie','tv'].map(type => {
				const order = def.sort === 'rating'
					? { sortBy:'vote_average.desc', voteCountGte:String(def.votes || 10) }
					: { sortBy:'popularity.desc' };
				return catalogue(type, {
					page:'1', ...filteredQuery(order, filters),
					...(providerIds.length ? { watchRegion:'GB', watchProviders:providerIds.join('|') } : {}),
					[type === 'movie' ? 'primaryReleaseDateGte' : 'firstAirDateGte']:since,
					[type === 'movie' ? 'primaryReleaseDateLte' : 'firstAirDateLte']:until
				});
			}));
			const seen = new Set();
			const items = mix(groups.map(group => group.items))
				.filter(item => item.date && item.date >= since && item.date <= until)
				.filter(item => ratingAllows(item, filters.minRating))
				.filter(item => { const id = item.type + ':' + item.id; if (seen.has(id)) return false; seen.add(id); return true; });
			if (def.sort === 'rating') {
				const rating = item => Number(item.ratings?.[0]?.value) || 0;
				const votes = item => Number(item.ratings?.[0]?.votes) || 0;
				items.sort((a, b) => rating(b) - rating(a) || votes(b) - votes(a));
			}
			return { provider, note:def.note, region:'GB', items };
		};
		return { key, load, provider, filters };
	}
	async function newReleaseSection(def, filter = {}) {
		const query = newReleaseQuery(def, filter);
		const snapshot = await reader(query.filters)(query.key, query.load);
		const { since, until } = releaseWindow(def.days || 7);
		const items = (snapshot.items || [])
			.filter(item => item.date && item.date >= since && item.date <= until)
			.slice(0, 12);
		return { id:def.id, title:def.title, note:snapshot.note || def.note, ...(query.provider ? { provider:query.provider } : {}), since, until, items };
	}
	function ukTitlesQuery(def, filter = {}) {
		const filters = discoverFilters(filter);
		const key = stableQueryKey('new-week', { section:'uk-titles', days:def.days || 7, ...filterFields(filters) });
		const load = async () => {
			const { since, until } = releaseWindow(def.days || 7);
			const groups = await Promise.all(['movie','tv'].map(type => catalogue(type, {
				page:'1', sortBy:'popularity.desc', ...filterParams(filters),
				[type === 'movie' ? 'primaryReleaseDateGte' : 'firstAirDateGte']:since,
				[type === 'movie' ? 'primaryReleaseDateLte' : 'firstAirDateLte']:until
			})));
			const candidates = mix(groups.map(group => group.items))
				.filter(item => item.date && item.date >= since && item.date <= until)
				.filter(item => ratingAllows(item, filters.minRating))
				.slice(0, 40);
			// A slow Seerr must not hold a Discover admission slot for minutes.
			// Stop starting new detail lookups after 15 seconds; already-found
			// UK titles are still returned and the origin cache improves retries.
			const deadline = Date.now() + 15000;
			const items = await mapLimit(candidates, 4, async item => {
				if (Date.now() > deadline) return null;
				const countries = await origins(item.type, item.id);
				return Array.isArray(countries) && countries.includes('GB') ? item : null;
			});
			return { note:def.note, region:'GB', items:items.slice(0, 12) };
		};
		return { key, load, filters };
	}
	async function ukTitlesSection(def, filter = {}) {
		if (typeof origins !== 'function') {
			const { since, until } = releaseWindow(def.days || 7);
			return { id:def.id, title:def.title, note:def.note, since, until, items:[] };
		}
		const query = ukTitlesQuery(def, filter);
		const snapshot = await reader(query.filters)(query.key, query.load);
		const { since, until } = releaseWindow(def.days || 7);
		const items = (snapshot.items || [])
			.filter(item => item.date && item.date >= since && item.date <= until)
			.slice(0, 12);
		return { id:def.id, title:def.title, note:snapshot.note || def.note, since, until, items };
	}
	// New releases in the last seven days, optionally for one streaming service.
	async function newThisWeek(providerId = null, filter = {}) {
		if (providerId != null) {
			const provider = providers.find(entry => entry.id === Number(providerId)) || ukServiceProviders.find(entry => entry.id === Number(providerId));
			if (!provider) throw fail('Choose a valid streaming service.');
			const def = newWeekDefinitions().find(entry => (entry.providers || []).length === 1 && entry.providers[0] === provider.id)
				|| { id:'service-' + provider.id, title:'New on ' + provider.name, note:'New releases on ' + provider.name + ' in the UK. Dates are original releases, not the date added to the service.', days:7, sort:'popular', providers:[provider.id] };
			const section = await newReleaseSection(def, filter);
			return { provider:section.provider, since:section.since, until:section.until, note:section.note, items:section.items };
		}
		const defs = newWeekDefinitions(), sections = [];
		let partial = false;
		for (let offset = 0; offset < defs.length; offset += 3) {
			const rows = await Promise.allSettled(defs.slice(offset, offset + 3).map(def => def.uk ? ukTitlesSection(def, filter) : newReleaseSection(def, filter)));
			for (const row of rows) {
				if (row.status === 'fulfilled') sections.push(row.value);
				else partial = true;
			}
		}
		if (!sections.length) throw Object.assign(new Error('New releases are unavailable just now. Please try again shortly.'), { status:503 });
		const { since, until } = releaseWindow(7);
		return { region:'GB', since, until, partial, sections };
	}
	function newWeekWarmers() {
		return newWeekDefinitions().map(def => {
			if (def.uk) return typeof origins === 'function' ? ukTitlesQuery(def) : null;
			return newReleaseQuery(def);
		}).filter(Boolean).map(query => ({ key:query.key, load:query.load }));
	}
	async function forYou(body) {
		const taste = preferences(body), top = [...taste.weights].filter(([,w]) => w>0).sort((a,b)=>b[1]-a[1]).slice(0,3);
		if (!top.length) return { personalized:false, sections:[], interests };
		const tasks = top.flatMap(([genre]) => ['movie','tv'].map(type => {
			const genreId = type === 'tv' && tvIds[genre] || Number(Object.keys(ids).find(id=>ids[id]===genre));
			return catalogue(type, { page:'1', genre:String(genreId), sortBy:'popularity.desc' });
		}));
		const results = await Promise.allSettled([...tasks, library(top.map(([name])=>name))]);
		const libraryResult = results.at(-1);
		const candidates = [...(libraryResult.status === 'fulfilled' ? libraryResult.value : []), ...results.slice(0,-1).flatMap(r=>r.status==='fulfilled' ? r.value.items : [])];
		if (results.every(r=>r.status==='rejected')) throw Object.assign(new Error('Recommendations are unavailable just now. Please try again.'), { status:503 });
		const items = rank(candidates, taste);
		const sections = [
			{ id:'watch', title:'Watch now', items:items.filter(i=>i.watchId).slice(0,12) },
			{ id:'request', title:'Find your next favourite', items:items.filter(i=>!i.watchId && i.requestable && ![2,3,4,5].includes(i.status)).slice(0,12) },
			{ id:'waiting', title:'On the way', items:items.filter(i=>!i.watchId && [2,3,4].includes(i.status)).slice(0,8) }
		];
		return { personalized:true, partial:results.some(r=>r.status==='rejected'), sections:await Promise.all(sections.map(async s=>({...s,items:await enrich(s.items)}))), interests };
	}
	// --- UK TV (S3) -----------------------------------------------------------
	// Seerr's discover schema accepts vote_average/vote_count pushdown, the
	// `language` original-language filter, watch providers and `network`, but
	// NOT with_origin_country/without_genres/with_original_language: the live
	// API answers those keys with HTTP 400 (probe 2026-12-08, seerr.json).
	// So:
	//  - the UK gate is the five UK broadcaster services (watchProviders+GB),
	//  - raw genreIds and originCountry are enforced on the returned payload,
	//  - the evergreen rail is the guarantee; the chart is editorial.
	// This keeps the query honest without per-item detail fetches for the
	// common case: a detail lookup only happens when originCountry is empty.
	function ukTvQuery(page, filters) {
		return {
			page:String(page), watchRegion:'GB',
			watchProviders:ukServiceProviders.map(provider => provider.id).join('|'),
			sortBy:'vote_average.desc',
			voteAverageGte:String(Math.max(UK_TV_MIN_RATING, filters.minRating || 0)),
			voteCountGte:String(UK_TV_VOTE_FLOOR),
			firstAirDateLte:new Date().toISOString().slice(0,10)
		};
	}
	async function ukTvRaw(page, filters) {
		const picked = [], seen = new Set();
		let cursor = page, pages = 1;
		// Sparse pages are expected: news/soap are common in a UK catalogue.
		for (let attempt = 0; attempt < 3 && picked.length < 24; attempt++) {
			const data = await cached('/discover/tv?' + new URLSearchParams(ukTvQuery(cursor, filters)));
			pages = Math.min(20, Number(data.totalPages) || 1);
			for (const item of data.results || []) {
				if (item.adult || !Number.isInteger(item.id) || seen.has(item.id)) continue;
				seen.add(item.id);
				if (!ukTvGenreAllows(item)) continue;
				picked.push(item);
				if (picked.length >= 24) break;
			}
			if (cursor >= pages) break;
			cursor++;
		}
		return { page, pages, results:picked };
	}
	async function ukTv(options = {}) {
		const filters = discoverFilters(options);
		const page = options.page === undefined ? 1 : Number(options.page);
		if (!Number.isInteger(page) || page < 1 || page > 20) throw fail('Choose a valid page.');
		const key = stableQueryKey('uk-tv', { page, ...filterFields(filters) });
		const load = async () => {
			const evergreen = await ukTvRaw(page, filters);
			let chart = [];
			let chartState = 'unavailable';
			if (page === 1 && typeof chartUkTv === 'function') {
				try { chart = ukTvChartRows(await chartUkTv()); chartState = chart.length ? 'available' : 'thin'; }
				catch { chart = []; chartState = 'unavailable'; }
			}
			// Only an empty origin_country needs a detail lookup; a slow detail
			// source never empties the rail, it just leaves that title unverified.
			const deadline = Date.now() + 10000;
			const resolved = await mapLimit(evergreen.results, 4, async item => {
				const countries = Array.isArray(item.originCountry) ? item.originCountry : [];
				if (countries.includes('GB')) return item;
				if (countries.length) return null;
				if (typeof ukOrigin !== 'function' || Date.now() > deadline) return item;
				try { return ukTvOriginAllows(item, await ukOrigin('tv', item.id)) ? item : null; }
				catch { return item; }
			});
			const items = [], seen = new Set();
			let fromChart = 0, fromEvergreen = 0;
			const add = item => {
				if (!item || !Number.isInteger(item.id)) return false;
				const id = (item.type === 'tv' ? 't' : 'm') + item.id;
				if (seen.has(id)) return false;
				if (!ratingAllows(item, filters.minRating)) return false;
				seen.add(id); items.push(item);
				return true;
			};
			for (const item of chart) { if (items.length >= 12) break; if (add(item)) fromChart++; }
			for (const item of resolved) { if (items.length >= 12) break; if (add(view(item, 'tv'))) fromEvergreen++; }
			const source = fromChart && fromEvergreen ? 'mixed' : fromChart ? 'chart' : 'evergreen';
			return { id:'ukTv', title:'UK TV', subLabel:ukTvSubLabel, page, pages:evergreen.pages,
				note:'British series, rated ' + Math.max(UK_TV_MIN_RATING, filters.minRating || 0).toFixed(1) + ' and above. News, talk, reality and soaps are excluded.',
				source, chartState, items };
		};
		return reader(filters)(key, load);
	}
	// One UK-TV See-all page: the same stable 30-item window as `genrePage`, so
	// the See-all landing is never capped at the rail's 12 and pages never
	// overlap or gap. The editorial chart stays on the home rail; the See-all
	// list is the evergreen UK-TV catalogue in a deterministic order (the UK
	// broadcaster gate and the rating floor ride the upstream query, the genre
	// and country gates are enforced here, per the S3 contract).
	async function ukTvPage(page, filters) {
		if (!Number.isInteger(page) || page < 1 || page > 20) throw fail('Choose a valid page.');
		const start = (page - 1) * SEE_ALL_PAGE_SIZE;
		const end = start + SEE_ALL_PAGE_SIZE;
		const accepted = [];
		const seen = new Set();
		let upstreamPage = 1, upstreamPages = 1, observed = SEE_ALL_PAGE_SIZE, exhausted = false;
		const deadline = Date.now() + 10000;
		const keep = item => {
			const viewed = view(item, 'tv');
			return ratingAllows(viewed, filters.minRating) ? viewed : null;
		};
		while (accepted.length < end) {
			const data = await cached('/discover/tv?' + new URLSearchParams(ukTvQuery(upstreamPage, filters)));
			upstreamPages = Math.min(20, Number(data.totalPages) || 1);
			if (upstreamPage === 1 && (data.results || []).length) observed = data.results.length;
			const raw = [];
			for (const item of data.results || []) {
				if (item.adult || !Number.isInteger(item.id) || seen.has(item.id)) continue;
				seen.add(item.id);
				if (!ukTvGenreAllows(item)) continue;
				raw.push(item);
			}
			const resolved = await mapLimit(raw, 4, async item => {
				const countries = Array.isArray(item.originCountry) ? item.originCountry : [];
				if (countries.includes('GB')) return keep(item);
				if (countries.length) return null;
				if (typeof ukOrigin !== 'function' || Date.now() > deadline) return keep(item);
				try { return ukTvOriginAllows(item, await ukOrigin('tv', item.id)) ? keep(item) : null; }
				catch { return keep(item); }
			});
			for (const item of resolved) { if (item) { accepted.push(item); if (accepted.length >= end) break; } }
			if (upstreamPage >= upstreamPages || !(data.results || []).length) { exhausted = upstreamPage >= upstreamPages; break; }
			upstreamPage++;
		}
		const pages = exhausted
			? Math.max(1, Math.ceil(accepted.length / SEE_ALL_PAGE_SIZE))
			: Math.max(page, Math.ceil(upstreamPages * observed / SEE_ALL_PAGE_SIZE));
		return { page, pages, items: accepted.slice(start, end) };
	}
	// --- Rails registry (S2) --------------------------------------------------
	function availableDefinitions() {
		return registryDefinitions().filter(def => def.kind !== 'rows' || typeof rails?.[def.id] === 'function');
	}
	function registryList() {
		return availableDefinitions().map(def => ({ id:def.id, title:def.title, ...(def.subLabel ? { subLabel:def.subLabel } : {}) }));
	}
	async function highRatedRail(filter = {}, page = 1) {
		const filters = discoverFilters(filter);
		const floor = Math.max(7.5, filters.minRating || 0);
		const key = stableQueryKey('high-rated', { page, ...filterFields(filters) });
		const load = async () => {
			const groups = await Promise.all(['movie','tv'].map(type => catalogue(type, {
				page:'1', ...filteredQuery({ sortBy:'vote_average.desc', voteCountGte:'50', voteAverageGte:String(floor) }, filters)
			})));
			const items = groups.flatMap(group => group.items)
				.filter(item => ratingAllows(item, floor, 50))
				.sort((a, b) => (canonicalRating(b)?.value || 0) - (canonicalRating(a)?.value || 0));
			return { items };
		};
		return reader(filters)(key, load);
	}
	// One high-rated See-all page: the deterministic rating-sorted list sliced
	// into stable 30-item windows, with honest page metadata (the home rail cap
	// of 12 lives in `categoryRail`, never here).
	async function highRatedPage(page, filters) {
		if (!Number.isInteger(page) || page < 1 || page > 20) throw fail('Choose a valid page.');
		const { items } = await highRatedRail(filters);
		const pages = Math.max(1, Math.ceil(items.length / SEE_ALL_PAGE_SIZE));
		return { page, pages, items: items.slice((page - 1) * SEE_ALL_PAGE_SIZE, page * SEE_ALL_PAGE_SIZE) };
	}
	async function registryRail(def, filters) {
		if (def.kind === 'ukTv') return (await ukTv(filters)).items;
		if (def.kind === 'genre') {
			const genreId = def.genreId || (def.type === 'tv' && tvIds[def.genre]) || Number(Object.keys(ids).find(id => ids[id] === def.genre));
			return (await genreRail(def.genre, genreId, def.type, 1, def.sort || 'popular', false, filters)).items;
		}
		if (def.kind === 'provider') return (await provider(def.provider, 'all', 1, { genre:'', sort:'release', ...filters })).items;
		if (def.kind === 'highRated') return (await highRatedRail(filters)).items;
		if (def.kind === 'rows') return (await rails[def.id](filters)).items || [];
		return [];
	}
	function categoryRegistry() {
		const categories = registryList();
		return { region:'GB', categories, cursor:categories.length ? encodeRegistryCursor({ at:0, seen:[] }) : null };
	}
	async function registryPage(options = {}) {
		const filters = discoverFilters(options);
		const wanted = options.limit === undefined ? 4 : Number(options.limit);
		if (!Number.isInteger(wanted) || wanted < 1 || wanted > 4) throw fail('Choose a valid page size.');
		const defs = availableDefinitions();
		let at = 0, seen = [];
		if (options.cursor !== undefined && options.cursor !== null && options.cursor !== '') {
			const cursor = decodeRegistryCursor(options.cursor, defs.length);
			at = cursor.at; seen = cursor.seen;
		} else if (options.page !== undefined && options.page !== null && options.page !== '') {
			const page = Number(options.page);
			if (!Number.isInteger(page) || page < 1 || page > 100) throw fail('Choose a valid page.');
			at = (page - 1) * wanted;
		}
		// Client-side "already rendered" buffer (contract cap 200), plus the ids
		// this cursor run has already emitted, so no row appears twice.
		const excluded = new Set((Array.isArray(options.excludeIds) ? options.excludeIds : []).slice(0, 200).map(value => String(value)));
		const seenSet = new Set(seen);
		const rows = [];
		let attempts = 0;
		while (at < defs.length && rows.length < wanted && attempts < wanted * 3) {
			const def = defs[at++]; attempts++;
			let items;
			try { items = await registryRail(def, filters); }
			catch { continue; } // an unavailable rail is skipped, never padded
			const rail = [];
			for (const item of items || []) {
				const id = String(item?.id ?? '');
				if (!id) continue;
				const key = (item.type === 'tv' ? 't' : 'm') + id;
				if (seenSet.has(key) || excluded.has(id) || excluded.has(key)) continue;
				seenSet.add(key); rail.push(item);
				if (rail.length >= REGISTRY_RAIL_ITEMS) break;
			}
			if (!rail.length) continue; // every item deduped: skip the category
			rows.push({ id:def.id, title:def.title, ...(def.subLabel ? { subLabel:def.subLabel } : {}), items:rail });
		}
		const done = at >= defs.length;
		// Bound the cursor's carry-over set; the oldest ids fall out first and
		// only the (long since emitted) tail rails lose cross-page dedupe.
		const carried = [...seenSet].slice(-200);
		return { rails:rows, cursor:done ? null : encodeRegistryCursor({ at, seen:carried }), done };
	}
	// One registry category as a home rail: the 12-card presentation cap lives
	// here, at the row build, never in the See-all landing below.
	async function categoryRail(id, options = {}) {
		const filters = discoverFilters(options);
		const def = availableDefinitions().find(entry => entry.id === String(id));
		if (!def) throw fail('Choose a valid category.');
		const page = options.page === undefined ? 1 : Number(options.page);
		if (!Number.isInteger(page) || page < 1 || page > 20) throw fail('Choose a valid page.');
		if (def.kind === 'genre') {
			const genreId = def.genreId || (def.type === 'tv' && tvIds[def.genre]) || Number(Object.keys(ids).find(value => ids[value] === def.genre));
			const result = await genreRail(def.genre, genreId, def.type, page, def.sort || 'popular', false, filters);
			return { id:def.id, title:def.title, page:result.page, pages:result.pages, items:result.items.slice(0, 12) };
		}
		if (def.kind === 'ukTv') {
			const result = await ukTv({ page, ...filters });
			return { id:def.id, title:def.title, subLabel:def.subLabel, page:result.page, pages:result.pages, items:result.items.slice(0, 12) };
		}
		if (def.kind === 'provider') {
			const result = await provider(def.provider, 'all', page, { genre:'', sort:'release', ...filters });
			return { id:def.id, title:def.title, page:result.page, pages:result.pages, items:result.items.slice(0, 12) };
		}
		if (page > 1) return { id:def.id, title:def.title, page, pages:1, items:[] };
		const items = def.kind === 'highRated' ? (await highRatedRail(filters)).items : def.kind === 'rows' ? (await rails[def.id](filters)).items || [] : [];
		return { id:def.id, title:def.title, ...(def.subLabel ? { subLabel:def.subLabel } : {}), page:1, pages:1, items:items.slice(0, 12) };
	}
	// One genre See-all page: fetch upstream pages until SEE_ALL_PAGE_SIZE items
	// are collected, then return the correct window. The window is computed from
	// a global item offset (fetched from upstream page 1 each time, which the
	// 180s route cache makes cheap), so pages never overlap or leave gaps even
	// when the upstream page size (20) does not divide SEE_ALL_PAGE_SIZE (30).
	async function genrePage(genre, genreId, type, page, sort, filters) {
		const documentary = genre === 'Documentary';
		const docLanguage = documentary ? filters.docLanguage : '';
		const strictLanguage = documentary && filters.strictLanguage;
		const start = (page - 1) * SEE_ALL_PAGE_SIZE;
		const end = start + SEE_ALL_PAGE_SIZE;
		const collected = [];
		let upstreamPage = 1;
		let upstreamPages = 1;
		let observed = SEE_ALL_PAGE_SIZE;
		let exhausted = false;
		while (collected.length < end) {
			const query = { ...filteredQuery(discoveryOrder(type, sort), filters) };
			if (docLanguage) query.language = docLanguage;
			const result = await catalogue(type, { page:String(upstreamPage), genre:String(genreId), ...query });
			upstreamPages = result.pages;
			if (upstreamPage === 1 && result.items.length) observed = result.items.length;
			collected.push(...result.items.filter(item => ratingAllows(item, filters.minRating) && (docLanguage ? languageAllows(item, docLanguage, strictLanguage) : true)));
			if (upstreamPage >= result.pages || !result.items.length) { exhausted = upstreamPage >= result.pages; break; }
			upstreamPage++;
		}
		const seeAllPages = exhausted
			? Math.max(1, Math.ceil(collected.length / SEE_ALL_PAGE_SIZE))
			: Math.max(page, Math.ceil(upstreamPages * observed / SEE_ALL_PAGE_SIZE));
		return { page, pages: seeAllPages, items: collected.slice(start, end) };
	}
	// One registry category, paged: the See-all landing behind a rail. Returns a
	// full page with no post-pagination slicing; the home rail cap (12) lives in
	// `categoryRail`, not here.
	async function categoryPage(id, options = {}) {
		const filters = discoverFilters(options);
		const def = availableDefinitions().find(entry => entry.id === String(id));
		if (!def) throw fail('Choose a valid category.');
		const page = options.page === undefined ? 1 : Number(options.page);
		if (!Number.isInteger(page) || page < 1 || page > 20) throw fail('Choose a valid page.');
		if (def.kind === 'genre') {
			const genreId = def.genreId || (def.type === 'tv' && tvIds[def.genre]) || Number(Object.keys(ids).find(value => ids[value] === def.genre));
			const result = await genrePage(def.genre, genreId, def.type, page, def.sort || 'popular', filters);
			return { id:def.id, title:def.title, page:result.page, pages:result.pages, items:result.items };
		}
		if (def.kind === 'ukTv') {
			const result = await ukTvPage(page, filters);
			return { id:def.id, title:def.title, subLabel:def.subLabel, page:result.page, pages:result.pages, items:result.items };
		}
		if (def.kind === 'provider') {
			const result = await providerPage(def.provider, page, { genre:'', sort:'release', ...filters });
			return { id:def.id, title:def.title, page:result.page, pages:result.pages, items:result.items };
		}
		if (def.kind === 'highRated') {
			const result = await highRatedPage(page, filters);
			return { id:def.id, title:def.title, subLabel:def.subLabel, page:result.page, pages:result.pages, items:result.items };
		}
		// `rows` rails (trending/charts) are single-shot editorial lists with no
		// upstream pagination: the full list rides page 1 and later pages are empty.
		if (page > 1) return { id:def.id, title:def.title, page, pages:1, items:[] };
		const items = (await rails[def.id](filters)).items || [];
		return { id:def.id, title:def.title, ...(def.subLabel ? { subLabel:def.subLabel } : {}), page:1, pages:1, items };
	}
	// Five default provider rails plus the fixed new-release shelves. The
	// scheduler must not multiply provider x type x genre x sort x page.
	function discoverWarmers() {
		return [
			...providers.map(provider => ({
				key: providerKey(provider.id, 'all', 1, null, 'release', {}),
				load: () => providerRaw(provider.id, 'all', 1, { genre:'', sort:'release' })
			})),
			...newWeekWarmers()
		];
	}
	return { provider, newThisWeek, forYou, category, ukTv, registryPage, categoryRail, categoryPage, categoryRegistry, registryList, discoverWarmers, newWeekWarmers };
}

const CURSOR_VERSION = 1;
const CURSOR_SEEN = /^[mt]\d{1,10}$/;

export function encodeRegistryCursor(state) {
	return Buffer.from(JSON.stringify({ v:CURSOR_VERSION, at:state.at, seen:state.seen })).toString('base64url');
}

export function decodeRegistryCursor(value, maximum = 200) {
	let data;
	try { data = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8')); }
	catch { throw fail('Choose a valid page.'); }
	if (!data || data.v !== CURSOR_VERSION || !Number.isInteger(data.at) || data.at < 0 || data.at > maximum) throw fail('Choose a valid page.');
	if (!Array.isArray(data.seen) || data.seen.length > 200 || data.seen.some(id => typeof id !== 'string' || !CURSOR_SEEN.test(id))) throw fail('Choose a valid page.');
	return { at:data.at, seen:data.seen };
}
