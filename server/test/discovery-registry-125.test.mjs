import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createDiscoveryFeeds, discoverFilters, quantiseRating, canonicalRating, filteredQuery,
	discoveryOrder, filterFields, ukTvChartRows, genreNames, ukTvExcludedGenres,
	ukTvDocumentaryGenre, registryDefinitions, decodeRegistryCursor
} from '../discovery-feeds.mjs';
import { createSeerr, mediaView } from '../seerr.mjs';
import { stableQueryKey } from '../discover-cache.mjs';

const feeds = (call, extra = {}) => createDiscoveryFeeds({ call, view:mediaView, enrich:async items => items, ...extra });
const nowPage = () => new Date().toISOString().slice(0, 10);

// A public-cache stub that records every key and replays the first load, so a
// test can prove which shared keys a filtered call travels through.
function keyedFeed(call, extra = {}) {
	const keys = [], saved = new Map();
	const service = feeds(call, {
		...extra,
		publicCache: { read:async (key, loader) => { keys.push(key); if (!saved.has(key)) saved.set(key, await loader()); return saved.get(key); }, generation:() => 'fixture' }
	});
	return { service, keys };
}

const railRow = (id, type = 'movie', extra = {}) => ({ id, title:'Title ' + id, mediaType:type, genreIds:[18], voteAverage:8, voteCount:100, originalLanguage:'en', ...(type === 'tv' ? { originCountry:['GB'], firstAirDate:'2020-01-01' } : { releaseDate:'2020-01-01' }), ...extra });

test('registry pages four rails with an opaque cursor and never repeat a category id', async () => {
	let next = 1000;
	const call = async route => {
		const url = new URL(route, 'https://test');
		if (!url.pathname.startsWith('/discover/')) throw Error('unexpected ' + route);
		const id = next++;
		return { page:1, totalPages:3, results:[railRow(id, url.pathname === '/discover/tv' ? 'tv' : 'movie')] };
	};
	const rails = {
		trending: async () => ({ items:[railRow(90001, 'tv')] }),
		netflixTop10: async () => ({ items:[railRow(90002, 'tv')] }),
		newThisWeek: async () => ({ items:[railRow(90003)] }),
		ukTvCharts: async () => ({ items:[railRow(90004, 'tv')] })
	};
	const service = feeds(call, { rails, chartUkTv:async () => [] });
	const listing = service.categoryRegistry();
	const ids = listing.categories.map(category => category.id);
	assert.equal(new Set(ids).size, ids.length);
	assert.equal(listing.cursor, service.categoryRegistry().cursor);
	assert.deepEqual(decodeRegistryCursor(listing.cursor, ids.length), { at:0, seen:[] });
	assert.equal(service.registryList().length, registryDefinitions().length);

	const emitted = [];
	let cursor = null, pages = 0, done = false;
	while (!done) {
		const page = await service.registryPage(cursor ? { cursor } : {});
		pages++;
		assert.ok(page.rails.length <= 4);
		for (const rail of page.rails) {
			assert.ok(rail.items.length <= 12);
			assert.ok(ids.includes(rail.id));
			emitted.push(rail.id);
		}
		cursor = page.cursor; done = page.done;
		if (pages === 1) {
			assert.equal(page.rails.length, 4);
			assert.equal(typeof page.cursor, 'string');
			assert.equal(page.done, false);
		}
		if (pages > 20) throw Error('registry never finished');
	}
	assert.equal(new Set(emitted).size, emitted.length, 'a category id was emitted twice');
	assert.deepEqual(new Set(emitted), new Set(ids));
	assert.equal(pages, Math.ceil(ids.length / 4));
	assert.equal(cursor, null);
	await assert.rejects(service.registryPage({ cursor:'not-a-cursor' }), /valid page/);
	assert.throws(() => decodeRegistryCursor('eyJ2IjoxLCJhdCI6OTk5LCJzZWVuIjpbXX0', ids.length), /valid page/);
	assert.throws(() => decodeRegistryCursor(undefined), /valid page/);
});

test('registry skips a rail whose items are all deduped instead of padding it', async () => {
	let next = 5000;
	const call = async route => {
		const url = new URL(route, 'https://test');
		const id = next++;
		return { page:1, totalPages:1, results:[railRow(id, url.pathname === '/discover/tv' ? 'tv' : 'movie')] };
	};
	// Every rail emits the same id, so only the first rail of the page survives.
	const shared = { id:4242, type:'movie', title:'Same', genres:[], ratings:[] };
	const rails = {
		trending: async () => ({ items:[shared] }),
		netflixTop10: async () => ({ items:[shared] }),
		newThisWeek: async () => ({ items:[shared] }),
		ukTvCharts: async () => ({ items:[shared] })
	};
	const service = feeds(call, { rails, chartUkTv:async () => [] });
	const page = await service.registryPage({ excludeIds:[] });
	assert.equal(page.rails[0].id, 'trending');
	assert.equal(page.rails.length, 4, 'later categories fill the page instead of padding an empty rail');
	assert.equal(page.rails.filter(rail => rail.items.some(item => item.id === 4242)).length, 1);
	assert.ok(!page.rails.some(rail => rail.id === 'netflixTop10' || rail.id === 'newThisWeek' || rail.id === 'ukTvCharts'));
	assert.equal(page.done, false, 'the cursor must still advance past skipped rails');
	const rest = await service.registryPage({ cursor:page.cursor });
	assert.ok(rest.rails.every(rail => !rail.items.some(item => item.id === 4242)));
});

test('minRating is quantised, pushed upstream with a vote floor, and changes the cache key', async () => {
	const { service, keys } = keyedFeed(async route => {
		const url = new URL(route, 'https://test');
		return { page:Number(url.searchParams.get('page') || 1), totalPages:2, results:[
			railRow(1, 'movie', { voteAverage:8, voteCount:100 }),
			railRow(2, 'movie', { voteAverage:5.9, voteCount:100 }),
			railRow(3, 'movie', { voteAverage:9.2, voteCount:10 }),
			{ id:4, title:'No rating', mediaType:'movie', genreIds:[18], releaseDate:'2020-01-01' }
		] };
	});
	assert.equal(quantiseRating(6.26), 6.5);
	assert.equal(quantiseRating(6.24), 6);
	assert.equal(quantiseRating(7), 7);
	assert.equal(quantiseRating(undefined), 0);
	for (const bad of [-1, 11, 'high', NaN]) assert.throws(() => quantiseRating(bad), /minimum rating/);

	const filtered = await service.category('Drama', 'movie', 1, 'popular', false, { minRating:6.26 });
	assert.deepEqual(filtered.items.map(item => item.id), [1]);
	const filteredKey = keys.at(-1);
	assert.match(filteredKey, /minRating=6\.5/);
	const plainKey = stableQueryKey('category', { genre:'Drama', type:'movie', page:1, sort:'popular', exclude:0 });
	assert.notEqual(filteredKey, plainKey);
	assert.match(filteredKey, /^category\|/);

	// Same quantised value -> same key (bounded key space).
	await service.category('Drama', 'movie', 1, 'popular', false, { minRating:6.74 });
	assert.equal(keys.at(-1), filteredKey);
	await service.category('Drama', 'movie', 1, 'popular', false, { minRating:6.24 });
	assert.match(keys.at(-1), /minRating=6\|/);

	// Quantised value is what goes upstream, with the 25-vote floor.
	const urls = [];
	const { service: spy } = keyedFeed(async route => {
		urls.push(new URL(route, 'https://test'));
		return { page:1, totalPages:1, results:[railRow(1)] };
	});
	await spy.category('Drama', 'movie', 1, 'rating', false, { minRating:6.4 });
	assert.equal(urls[0].searchParams.get('voteAverageGte'), '6.5');
	assert.equal(urls[0].searchParams.get('voteCountGte'), '50', 'the stricter rating-sort floor wins');
	const result = await spy.category('Drama', 'movie', 1, 'popular', false, { minRating:6.4 });
	assert.equal(result.items.length, 1);
	assert.equal(urls[1].searchParams.get('voteCountGte'), '25');
	assert.equal(filteredQuery(discoveryOrder('movie', 'rating'), discoverFilters({ minRating:7 })).voteCountGte, '50');
});

test('docLanguage maps to the original-language pushdown and keeps unknown languages unless strict', async () => {
	const routes = [];
	const call = async route => {
		const url = new URL(route, 'https://test');
		routes.push(url);
		return { page:1, totalPages:1, results:[
			railRow(1, 'movie', { originalLanguage:'en' }),
			railRow(2, 'movie', { originalLanguage:'fr' }),
			{ id:3, title:'Unknown language', mediaType:'movie', genreIds:[99], voteAverage:8, voteCount:100, releaseDate:'2020-01-01' }
		] };
	};
	const { service } = keyedFeed(call);
	const kept = await service.category('Documentary', 'movie', 1, 'popular', false, { docLanguage:'en' });
	assert.equal(routes[0].searchParams.get('language'), 'en');
	assert.deepEqual(kept.items.map(item => item.id), [1, 3], 'unknown language is kept, not silently dropped');
	const strict = await service.category('Documentary', 'movie', 1, 'popular', false, { docLanguage:'en', strictLanguage:true });
	assert.deepEqual(strict.items.map(item => item.id), [1]);
	assert.equal(strict.items[0].originalLanguage, 'en');
	for (const bad of ['eng', 'EN-gb', 'e']) assert.throws(() => discoverFilters({ docLanguage:bad }), /language/);
	assert.deepEqual(discoverFilters({}), { minRating:0, docLanguage:'', strictLanguage:false });
});

test('minRating enters every key; docLanguage enters only the documentaries key', async () => {
	const urls = [];
	const { service, keys } = keyedFeed(async route => {
		const url = new URL(route, 'https://test');
		urls.push(url);
		return { page:1, totalPages:1, results:[railRow(Number(url.searchParams.get('genre') || 1), url.pathname === '/discover/tv' ? 'tv' : 'movie')] };
	}, { origins:async () => ['GB'] });

	// A non-documentary category honours minRating but ignores docLanguage.
	await service.category('Drama', 'movie', 1, 'popular', false, { minRating:6.5, docLanguage:'en' });
	const dramaKey = keys.at(-1);
	assert.match(dramaKey, /minRating=6\.5/);
	assert.doesNotMatch(dramaKey, /lang=en/);

	// The documentaries category alone keys on the language.
	await service.category('Documentary', 'movie', 1, 'popular', false, { minRating:6.5, docLanguage:'en' });
	const docKey = keys.at(-1);
	assert.match(docKey, /minRating=6\.5/);
	assert.match(docKey, /lang=en/);

	// Provider, new-week and high-rated rails ignore docLanguage entirely.
	await service.provider(8, 'movie', 1, { genre:'', sort:'release', minRating:6.5, docLanguage:'en' });
	const providerKey = keys.at(-1);
	assert.match(providerKey, /^provider\|/);
	assert.match(providerKey, /minRating=6\.5/);
	assert.doesNotMatch(providerKey, /lang=en/);

	await service.newThisWeek(null, { minRating:6.5, docLanguage:'en' });
	const weekKeys = keys.filter(key => key.startsWith('new-week|'));
	assert.ok(weekKeys.length >= 2);
	assert.ok(weekKeys.every(key => key.includes('minRating=6.5') && !key.includes('lang=en')));

	await service.categoryRail('highRated', { minRating:8, docLanguage:'en' });
	const highKeys = keys.filter(key => key.startsWith('high-rated|'));
	assert.equal(highKeys.length, 1);
	assert.ok(highKeys[0].includes('minRating=8') && !highKeys[0].includes('lang=en'));
	assert.ok(urls.some(url => url.searchParams.get('voteAverageGte') === '8' && url.searchParams.get('language') === null));

	assert.deepEqual(filterFields(discoverFilters({})), {});
	assert.deepEqual(filterFields(discoverFilters({ minRating:6.5, docLanguage:'en', strictLanguage:true })), { minRating:6.5 });
});

test('unfiltered calls keep today\'s request shape and cache keys', async () => {
	const routes = [];
	const { service, keys } = keyedFeed(async route => {
		const url = new URL(route, 'https://test');
		routes.push(url);
		return { page:1, totalPages:1, results:[railRow(Number(url.searchParams.get('genre') || 1), url.pathname === '/discover/tv' ? 'tv' : 'movie')] };
	}, { origins:async () => ['GB'] });

	await service.category('Drama', 'movie', 1);
	assert.deepEqual([...routes[0].searchParams.keys()], ['page', 'genre', 'sortBy']);
	assert.equal(routes[0].searchParams.get('sortBy'), 'popularity.desc');
	assert.equal(keys.at(-1), stableQueryKey('category', { genre:'Drama', type:'movie', page:1, sort:'popular', exclude:0 }));

	await service.provider(8);
	assert.equal(routes[1].searchParams.get('voteAverageGte'), null);
	assert.equal(routes[1].searchParams.get('language'), null);
	assert.equal(keys.at(-1), stableQueryKey('provider', { id:8, type:'all', page:1, sort:'release', genre:'', region:'GB' }));

	await service.newThisWeek();
	for (const url of routes.slice(2)) {
		assert.equal(url.searchParams.get('voteAverageGte'), null);
		assert.equal(url.searchParams.get('language'), null);
	}
	assert.ok(keys.filter(key => key.startsWith('new-week|')).every(key => !key.includes('minRating') && !key.includes('lang=')));
});

test('UK TV excludes news, talk, reality and soap by raw TMDB id, not canonical genre', async () => {
	// The trap: canonicalisation drops these names entirely, so a string
	// predicate can never express them.
	assert.deepEqual(genreNames({ genreIds:[10763, 10767, 10764, 10766] }), []);
	assert.deepEqual(mediaView({ id:1, title:'Ten O\'Clock News', genreIds:[10763] }, 'tv').genres, []);
	assert.deepEqual(ukTvExcludedGenres, [10763, 10767, 10764, 10766]);

	const urls = [];
	const { service } = keyedFeed(async route => {
		const url = new URL(route, 'https://test');
		urls.push(url);
		return { page:1, totalPages:4, results:[
			railRow(1, 'tv', { genreIds:[10763] }), // News
			railRow(2, 'tv', { genreIds:[10767] }), // Talk
			railRow(3, 'tv', { genreIds:[10764] }), // Reality
			railRow(4, 'tv', { genreIds:[10766] }), // Soap
			railRow(5, 'tv', { genreIds:[18] }),    // Drama
			railRow(6, 'tv', { genreIds:[99] }),    // Documentary: own rail
			railRow(7, 'tv', { genreIds:[18], originCountry:['US'] }) // not British
		] };
	}, { chartUkTv:async () => [] });
	const result = await service.ukTv();
	assert.equal(urls[0].pathname, '/discover/tv');
	// Seerr strips with_origin_country/without_genres from the discover query,
	// so the UK gate is the broadcaster-services pushdown and the raw payload
	// is filtered here. Documented deviation from TV-UX 8.2.
	assert.equal(urls[0].searchParams.get('withOriginCountry'), null);
	assert.equal(urls[0].searchParams.get('withoutGenres'), null);
	assert.equal(urls[0].searchParams.get('watchRegion'), 'GB');
	assert.equal(urls[0].searchParams.get('watchProviders'), '38|41|103|333|39');
	assert.ok(Number(urls[0].searchParams.get('voteAverageGte')) >= 7);
	assert.equal(urls[0].searchParams.get('voteCountGte'), '50');
	assert.ok(urls[0].searchParams.get('firstAirDateLte'));
	assert.deepEqual(result.items.map(item => item.id), [5]);
	assert.equal(result.source, 'evergreen');
	assert.equal(result.subLabel, 'British series · no news');
});

test('UK TV country gate keeps GB co-productions and falls back to UK networks only when origin is empty', async () => {
	const originCalls = [];
	const service = feeds(async () => ({ page:1, totalPages:2, results:[
		railRow(30, 'tv', { originCountry:['US'] }),
		railRow(31, 'tv', { originCountry:['GB', 'US'] }),
		railRow(32, 'tv', { originCountry:[] }),
		railRow(33, 'tv', { originCountry:[] }),
		railRow(34, 'tv', { originCountry:[] })
	] }), {
		chartUkTv:async () => [],
		ukOrigin:async (type, id) => {
			originCalls.push(id);
			if (id === 32) return { countries:[], networks:['BBC One'] };
			if (id === 33) return { countries:[], networks:['NBC'] };
			throw Error('detail unavailable');
		}
	});
	const result = await service.ukTv();
	assert.deepEqual(result.items.map(item => item.id), [31, 32, 34]);
	assert.deepEqual(originCalls, [32, 33, 34], 'a detail lookup only happens when origin_country is empty');
});

test('UK TV chart rows are filtered on raw ids and ghosts are dropped', () => {
	const rating = (value, votes) => [{ source:'TMDB', value, max:10, votes }];
	const rows = [
		{ id:10, type:'tv', genreIds:[10763], ratings:rating(8, 100) },
		{ id:11, type:'tv', genreIds:[10767], ratings:rating(8, 100) },
		{ id:12, type:'tv', genreIds:[10764], ratings:rating(8, 100) },
		{ id:13, type:'tv', genreIds:[10766], ratings:rating(8, 100) },
		{ id:14, type:'tv', genreIds:[99], ratings:rating(8, 100) },
		{ id:15, type:'tv', genreIds:[18], ratings:rating(8, 100) },
		{ id:16, type:'tv', genreIds:[18], ratings:rating(6.5, 100) },
		{ id:17, type:'tv', genreIds:[18], ratings:rating(8, 10) },
		{ id:18, type:'tv', genreIds:[18], ratings:[] },
		{ id:null, type:'tv', title:'Chart ghost', ratings:[], statusLabel:'Find this title' },
		{ id:19, type:'movie', genreIds:[18], ratings:rating(8, 100) }
	];
	assert.deepEqual(ukTvChartRows(rows).map(row => row.id), [15, 18]);
	assert.deepEqual(ukTvChartRows(null), []);
	// The genre check reads the numeric payload, not the canonical names.
	assert.deepEqual(ukTvChartRows([{ id:20, type:'tv', genres:['Drama'], ratings:rating(8, 100), genreIds:[10764] }]), []);
	assert.deepEqual(ukTvChartRows([{ id:21, type:'tv', genres:[{ id:10763, name:'News' }], ratings:rating(8, 100) }]), []);
});

test('UK TV merges verified chart rows and falls back to the evergreen rail when the chart is thin or missing', async () => {
	const evergreen = async () => ({ page:1, totalPages:5, results:[
		railRow(101, 'tv'), railRow(102, 'tv'), railRow(103, 'tv'), railRow(104, 'tv')
	] });
	const chartItem = id => ({ id, type:'tv', title:'Chart ' + id, genres:[], ratings:[{ source:'TMDB', value:8, max:10, votes:120 }], genreIds:[18] });

	const emptyChart = await feeds(evergreen, { chartUkTv:async () => [] }).ukTv();
	assert.equal(emptyChart.source, 'evergreen');
	assert.deepEqual(emptyChart.items.map(item => item.id), [101, 102, 103, 104]);

	const brokenChart = await feeds(evergreen, { chartUkTv:async () => { throw Error('BARB unavailable'); } }).ukTv();
	assert.equal(brokenChart.source, 'evergreen');
	assert.equal(brokenChart.items.length, 4);

	const merged = await feeds(evergreen, { chartUkTv:async () => [chartItem(201), chartItem(201), { id:null, type:'tv', title:'ghost' }] }).ukTv();
	assert.equal(merged.source, 'mixed');
	assert.deepEqual(merged.items.map(item => item.id), [201, 101, 102, 103, 104]);

	const fullChart = await feeds(evergreen, { chartUkTv:async () => Array.from({ length:12 }, (_, index) => chartItem(300 + index)) }).ukTv();
	assert.equal(fullChart.source, 'chart');
	assert.equal(fullChart.items.length, 12);
});

test('Seerr exposes the registry and UK TV rail with filters wired through', async () => {
	const config = () => ({ url:'http://seerr.test', key:'fixture' });
	const seen = [];
	const service = createSeerr({ config, chartSource:async () => [], fetcher:async url => {
		const parsed = new URL(url);
		seen.push(parsed);
		if (parsed.pathname === '/api/v1/discover/tv') {
			return Response.json({ page:1, totalPages:3, results:[
				{ id:1, name:'A UK drama', mediaType:'tv', genreIds:[18], originCountry:['GB'], voteAverage:8.2, voteCount:200, firstAirDate:'2020-01-01', originalLanguage:'en' },
				{ id:2, name:'News at Ten', mediaType:'tv', genreIds:[10763], originCountry:['GB'], voteAverage:8, voteCount:200, firstAirDate:'2020-01-01' }
			] });
		}
		return Response.json({ page:1, totalPages:1, results:[] });
	} });
	for (const name of ['ukTv', 'registryPage', 'categoryRail', 'categoryRegistry', 'registryList']) assert.equal(typeof service[name], 'function');
	const rail = await service.ukTv({ minRating:6.5 });
	assert.deepEqual(rail.items.map(item => item.id), [1]);
	const tv = seen.find(url => url.pathname === '/api/v1/discover/tv');
	assert.equal(tv.searchParams.get('voteAverageGte'), '7');
	assert.equal(tv.searchParams.get('watchProviders'), '38|41|103|333|39');
	assert.equal(tv.searchParams.get('watchRegion'), 'GB');
	const listing = service.categoryRegistry();
	assert.ok(listing.categories.some(category => category.id === 'ukTv'));
	assert.ok(listing.categories.some(category => category.id === 'seriesReality'));
	await assert.rejects(service.categoryRail('not-a-category'), /valid category/);
	await assert.rejects(service.browse('', 1, 'movie', 'popular', false, { minRating:12 }), /minimum rating/);
	// Browse keeps its historical URL and search stays unfiltered.
	const before = seen.length;
	const browse = await service.browse('', 1, 'movie', 'popular');
	assert.equal(browse.items.length, 0);
	assert.equal(seen[before].search, '?page=1');
});

test('normalised ratings prefer TMDB and treat unknown as unknown, not zero', () => {
	assert.deepEqual(canonicalRating(mediaView({ id:1, title:'x', voteAverage:7.4, voteCount:40 }, 'movie')), { value:7.4, votes:40 });
	// Precedence is fixed, not array order: IMDb first still loses to TMDB.
	assert.deepEqual(canonicalRating({ ratings:[{ source:'IMDb', value:8, max:10, votes:500 }, { source:'TMDB', value:7, max:10, votes:500 }] }), { value:7, votes:500 });
	assert.equal(canonicalRating({ ratings:[] }), null);
	assert.equal(canonicalRating({}), null);
	// A source-less entry (no TMDB/IMDb/Trakt/RT source) is unknown.
	assert.equal(canonicalRating({ ratings:[{ value:88, max:100, votes:5 }] }), null);
	// Rotten Tomatoes with no vote count reports 0 votes, so any vote floor drops it.
	assert.deepEqual(canonicalRating({ ratings:[{ source:'Rotten Tomatoes', value:85, max:100, votes:0 }] }), { value:8.5, votes:0 });
});

test('the registry lists the six streaming rails right after trending/newThisWeek and keeps every id once', () => {
	assert.deepEqual(registryDefinitions().map(def => def.id), [
		'trending', 'newThisWeek',
		'netflixTop10', 'providerNetflix', 'providerDisney', 'providerApple', 'providerPrime', 'providerParamount',
		'ukTv', 'documentaries', 'ukTvCharts',
		'filmsAction', 'filmsComedy', 'filmsDrama', 'filmsThriller', 'filmsFamily',
		'seriesCrime', 'seriesComedy', 'seriesDrama', 'highRated',
		'seriesSciFi', 'filmsRomance', 'filmsHorror', 'filmsAnimation', 'seriesHistory', 'seriesReality'
	]);
});
