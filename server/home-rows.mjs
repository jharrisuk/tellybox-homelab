// Home rows feed — the pure pagination/dedupe/cursor contract for S1.
//
// This module owns the mechanics of the paginated `POST /api/web/home` rows
// feed: the fixed personal-row order, the 4-rows-per-page cursor, cross-page
// item dedupe, the conservative min-rating / doc-language filters and the
// recordings-count shape. It is deliberately side-effect free so it can be
// exercised by node:test without a running server, network or catalogue.
//
// The row *sources* live in server.mjs (`buildHomeRows`): this module only
// receives an already-built ordered row list (personal rows + the Discover
// rails registry tail) and turns it into pages. A `source` string on each
// fixed-row entry is a hint for that glue, never acted on here.

import { recordingsCountSnapshot } from './recordings.mjs';

export const HOME_ROW_ITEMS = 12;
export const EXCLUDE_IDS_CAP = 200;
export const HOME_PAGE_MAX = 1000;
// Page composition: page 0 carries every personal row plus the first two
// registry rails, so Home opens with something to discover; each later page
// carries this many registry rails.
export const HOME_PAGE0_REGISTRY_RAILS = 2;
export const HOME_REGISTRY_RAILS_PER_PAGE = 6;
// Bounded safety cap on the emitted-item set carried inside the cursor, so a
// hostile/very large cursor can never grow unbounded.
const CURSOR_EMITTED_CAP = 5000;
// A cursor is only ever valid for this format version. Bumped to 2 when the
// page composition changed (page 0 now carries all personal rows + 2 registry
// rails), and to 3 when the frontier changed from an index into the rebuilt
// row list to a position in the static registry order, so an in-flight cursor
// from either older walk is ignored.
const CURSOR_VERSION = 3;

// The fixed personal rows, in contract order. These are the rows that have no
// Discover registry source (they come straight from the built Home feed). The
// category tail is NOT defined here: it is driven at runtime from the Discover
// rails registry (server.mjs builds one rail per registry id), so there is a
// single source of truth for the tail and no duplicated list to drift.
//
// `newEpisodes` and `goodNight` are deliberately absent: neither has a server
// source today (new episodes are built client-side from the releases endpoint;
// "A good night in" is an app-side shelf). The app must not expect those ids.
// `source` is a hint for the server-side builder (server.mjs) and is ignored by
// this module.
export const HOME_FIXED_ROWS = [
	{ id: 'continue', title: 'Continue watching', seeAll: 'continue', source: 'continue' },
	{ id: 'newlyAvailable', title: 'Newly available', seeAll: 'newly-available', source: 'recent' },
	{ id: 'becauseYouWatched', title: 'Because you watched', source: 'for-you' },
	{ id: 'filmsRecent', title: 'Recently added films', seeAll: 'films-recent', source: 'recent:movie' },
	{ id: 'seriesRecent', title: 'Recently added series', seeAll: 'series-recent', source: 'recent:series' },
	{ id: 'favourites', title: 'Your favourites', seeAll: 'favourites', source: 'favourites' }
];
export const HOME_FIXED_ROW_IDS = HOME_FIXED_ROWS.map(row => row.id);

// `docLanguage` is a documentaries-only filter: it scopes the single
// `documentaries` registry rail (the Discover documentaries category), never
// any other category or the fixed personal rows.
const DOC_LANGUAGE_ROW_ID = 'documentaries';

/**
 * Map one Discover rails-registry entry (`{ id, title, subLabel? }`) to a home
 * row definition. The registry id is also the `seeAll` target (the See-all
 * landing is `/api/discover/category?id=<id>`). Used by the server glue to turn
 * the shared registry into the Home tail, and testable here without the glue.
 */
export function homeRegistryRow(def) {
	const id = String(def?.id || '');
	if (!id) return null;
	return { id, title: String(def?.title || id), ...(def?.subLabel ? { subLabel: String(def.subLabel) } : {}), seeAll: id };
}

/** Quantise a 0-10 rating to 0.5 steps; 0 (and absent/unknown) means "off". */
export function quantizeMinRating(value) {
	if (value === undefined || value === null || value === '') return null;
	const number = Number(value);
	if (!Number.isFinite(number)) return null;
	const clamped = Math.max(0, Math.min(10, number));
	const quantised = Math.round(clamped * 2) / 2;
	return quantised > 0 ? quantised : null;
}

/** Normalise an ISO 639-1 (or "") documentary language to null when no filter. */
export function normalizeDocLanguage(value) {
	if (typeof value !== 'string') return null;
	const lang = value.trim().toLowerCase();
	if (!lang) return null;
	return /^[a-z]{2}$/.test(lang) ? lang : null;
}

/** Normalise the excludeIds ring-buffer; returns [] when absent, null on a bad shape. */
export function normalizeExcludeIds(value) {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return null;
	const seen = new Set(), out = [];
	for (const entry of value) {
		if (typeof entry !== 'string') continue;
		const id = entry.trim().toLowerCase();
		if (!id || seen.has(id)) continue;
		if (out.length >= EXCLUDE_IDS_CAP) break;
		seen.add(id);
		out.push(id);
	}
	return out;
}

/** Parse/validate the paging half of a home request body. Never throws. */
export function homeRowsPagingRequest(body = {}) {
	const source = body && typeof body === 'object' ? body : {};
	const hasRowsPage = source.rowsPage !== undefined && source.rowsPage !== null;
	const hasCursor = typeof source.rowsCursor === 'string' && source.rowsCursor !== '';
	const paging = hasRowsPage || hasCursor;
	let rowsPage = 0;
	if (hasRowsPage) {
		const number = Number(source.rowsPage);
		if (!Number.isInteger(number) || number < 0 || number > HOME_PAGE_MAX) return { paging, error: 'Invalid home page.' };
		rowsPage = number;
	}
	const excludeIds = normalizeExcludeIds(source.excludeIds);
	if (excludeIds === null) return { paging, error: 'Invalid excluded-title list.' };
	return {
		paging,
		rowsPage,
		cursorRaw: hasCursor ? source.rowsCursor : null,
		excludeIds,
		minRating: quantizeMinRating(source.minRating),
		docLanguage: normalizeDocLanguage(source.docLanguage)
	};
}

/**
 * Extra segments appended to the home memo key; empty when no filter is set.
 * Both values are re-normalised here so the key is bounded and equivalent
 * regardless of the caller's precision (6.0 and 6.2 share a key, 6.3 and 6.5
 * share a key).
 */
export function homeRowsMemoKeySegments({ minRating = null, docLanguage = null } = {}) {
	const segments = [];
	const rating = quantizeMinRating(minRating);
	if (rating != null) segments.push('mr:' + rating);
	const lang = normalizeDocLanguage(docLanguage);
	if (lang != null) segments.push('dl:' + lang);
	return segments;
}

/** Canonical dedupe key for one card. Stable across local/streamed sources. */
export function homeRowsItemKey(item) {
	if (!item || typeof item !== 'object') return '';
	const type = String(item.Type || item.type || '');
	const ids = item.ProviderIds || {};
	if (ids.Tmdb) return type + ':tmdb:' + ids.Tmdb;
	if (/^tt\d+$/.test(String(ids.Imdb || ''))) return type + ':imdb:' + ids.Imdb;
	const id = String(item.Id || item.id || '').trim();
	if (id) return type + ':id:' + id;
	const name = String(item.Name || item.title || '').trim().toLowerCase();
	return type + ':name:' + name + ':' + (item.ProductionYear || item.year || '');
}

/** Candidate identity keys (lowercase) an excludeIds entry could match. */
export function itemDedupeKeys(item) {
	if (!item || typeof item !== 'object') return [];
	const keys = [];
	const id = String(item.Id || item.id || '').trim();
	if (id) keys.push(id.toLowerCase());
	const ids = item.ProviderIds || {};
	const tmdb = String(ids.Tmdb || '').trim();
	if (tmdb) {
		const type = item.Type === 'Series' || item.type === 'tv' ? 'tv' : 'movie';
		keys.push('tmdb:' + type + ':' + tmdb, 'tmdb:movie:' + tmdb, 'tmdb:tv:' + tmdb);
	}
	const imdb = String(ids.Imdb || '').trim();
	if (imdb) keys.push('imdb:' + imdb.toLowerCase(), imdb.toLowerCase());
	return keys;
}

/** True when the card's identity is present in an already-rendered id set. */
export function isExcluded(item, excludeSet) {
	if (!excludeSet || !excludeSet.size) return false;
	const canonical = homeRowsItemKey(item);
	if (canonical && excludeSet.has(canonical.toLowerCase())) return true;
	return itemDedupeKeys(item).some(key => excludeSet.has(key));
}

/**
 * Normalise one item `rating` value to a finite number, or null when unknown.
 * `Number(null)` and `Number("")` both evaluate to 0, so `null`, `undefined`
 * and `""` must be recognised as unknown *before* any numeric conversion; a
 * genuine numeric 0 stays a real rating.
 */
export function normalizeItemRating(value) {
	if (value === null || value === undefined || value === '') return null;
	const rating = Number(value);
	return Number.isFinite(rating) ? rating : null;
}

/**
 * Normalise the two contract item fields that may or may not exist yet.
 * `originalLanguage` is passed through when present and null otherwise; items
 * without it are never dropped (the filter can only act on what is known).
 */
export function homeCardView(item) {
	if (!item || typeof item !== 'object') return item;
	const rating = normalizeItemRating(item.rating);
	return {
		...item,
		rating: Number.isFinite(rating) && rating >= 0 && rating <= 10 ? rating : null,
		originalLanguage: typeof item.originalLanguage === 'string' && item.originalLanguage
			? item.originalLanguage
			: typeof item.original_language === 'string' && item.original_language ? item.original_language : null
	};
}

/**
 * Conservative filters, applied to already-normalised cards. Unknown rating is
 * kept (strictness is S5's pushdown work); unknown language is kept (SCOPE 5:
 * "do not drop them"), so a filter only ever removes items whose field is
 * present and fails the threshold.
 */
export function filterRowItems(items, { minRating = null, docLanguage = null } = {}) {
	if (!Array.isArray(items)) return [];
	return items.map(homeCardView).filter(view => {
		if (!view || typeof view !== 'object') return false;
		if (minRating != null && minRating > 0 && Number.isFinite(view.rating) && view.rating < minRating) return false;
		if (docLanguage && typeof view.originalLanguage === 'string' && view.originalLanguage
			&& view.originalLanguage.toLowerCase() !== docLanguage) return false;
		return true;
	});
}

export function encodeRowsCursor(state) {
	return Buffer.from(JSON.stringify(state)).toString('base64url');
}

export function decodeRowsCursor(value) {
	if (typeof value !== 'string' || !value) return null;
	try {
		const state = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
		if (!state || typeof state !== 'object' || state.v !== CURSOR_VERSION) return null;
		const p = Number(state.p);
		if (!Number.isInteger(p) || p < 0) return null;
		const i = Array.isArray(state.i) ? state.i.filter(key => typeof key === 'string').slice(0, CURSOR_EMITTED_CAP) : [];
		return { p, i };
	} catch {
		return null;
	}
}

function dedupeAndSlice(items, { exclude, emitted, minRating, docLanguage, ratingFilter = true, docLanguageFilter = false, personal = false }) {
	if (!Array.isArray(items)) return [];
	const out = [];
	for (const item of items) {
		const view = homeCardView(item);
		const key = homeRowsItemKey(view);
		// Personal rows are independent of each other: a title may honestly sit
		// in both Continue and Favourites, so they never dedupe against the
		// shared `emitted` set. They still honour the client's `exclude` ring
		// buffer, and their items still enter `emitted` so the registry rails
		// keep deduping against them exactly as before.
		if (personal ? (!key || isExcluded(view, exclude)) : (!key || emitted.has(key) || isExcluded(view, exclude))) continue;
		// `minRating` is a catalogue quality filter for the Discover registry
		// tail (never the fixed personal rows); `docLanguage` is documentaries-
		// only (the `documentaries` rail, never any other category or personal
		// row). Dedupe (exclude/emitted) still applies to every row.
		if (ratingFilter && minRating != null && minRating > 0 && Number.isFinite(view.rating) && view.rating < minRating) continue;
		if (docLanguageFilter && docLanguage && typeof view.originalLanguage === 'string' && view.originalLanguage
			&& view.originalLanguage.toLowerCase() !== docLanguage) continue;
		out.push(view);
		emitted.add(key);
		if (out.length >= HOME_ROW_ITEMS) break;
	}
	return out;
}

/**
 * Shape one emitted home row. `id` is the row id; title/subLabel/seeAll come
 * from the row definition, defaulting the title to the id.
 */
function homeRowView(row, id, items) {
	return {
		id,
		title: row.title != null && row.title !== '' ? String(row.title) : id,
		...(row.subLabel != null && row.subLabel !== '' ? { subLabel: String(row.subLabel) } : {}),
		...(row.seeAll != null && row.seeAll !== '' ? { seeAll: String(row.seeAll) } : {}),
		items
	};
}

/**
 * Emit one page of registry rails starting at the static registry position
 * `start`, mutating `emitted` and returning the next registry position. The
 * fixed personal rows ride page 0 only (never later pages) and are independent
 * of the registry frontier. Page 0 also carries the first
 * `HOME_PAGE0_REGISTRY_RAILS` registry rails; each later page carries
 * `HOME_REGISTRY_RAILS_PER_PAGE`. An empty or missing rail is skipped without
 * consuming a slot, but the frontier always advances by registry position so a
 * rail that was truncated (missing) on one request is still reached correctly
 * on the next — the cursor is independent of the rebuilt row list.
 */
function emitHomePage({ personal, registryByPos, registryLength, start, exclude, emitted, minRating, docLanguage, firstPage }) {
	const registryBudget = firstPage ? HOME_PAGE0_REGISTRY_RAILS : HOME_REGISTRY_RAILS_PER_PAGE;
	const page = [];
	if (firstPage) {
		for (const row of personal) {
			const id = String(row.id || '');
			if (!id) continue;
			const items = dedupeAndSlice(row.items, { exclude, emitted, minRating, docLanguage, ratingFilter: false, docLanguageFilter: false, personal: true });
			if (!items.length) continue;
			page.push(homeRowView(row, id, items));
		}
	}
	let registryEmitted = 0;
	let pos = start;
	for (; pos < registryLength && registryEmitted < registryBudget; pos++) {
		const row = registryByPos.get(pos);
		if (!row || typeof row !== 'object') continue; // truncated rail: skipped, frontier still advances
		const id = String(row.id || '');
		if (!id) continue;
		// The catalogue filters apply to the registry tail only; `docLanguage`
		// further narrows to the `documentaries` rail alone.
		const items = dedupeAndSlice(row.items, { exclude, emitted, minRating, docLanguage, ratingFilter: true, docLanguageFilter: id === DOC_LANGUAGE_ROW_ID });
		if (!items.length) continue; // empty rail: skipped, no slot consumed
		page.push(homeRowView(row, id, items));
		registryEmitted++;
	}
	return { page, nextPos: pos };
}

/**
 * Turn a fully-built, ordered row list into one page.
 *
 * `rows` — ordered array of `{ id, title, subLabel?, seeAll?, registryIndex?, items }`.
 * `registryLength` — the total number of registry categories in the static
 * Discover order (from `seerr.registryList().length`). Required for the cursor
 * frontier to stay independent of which rails a given rebuild happened to
 * resolve; when omitted it is inferred from the rails present.
 * `paging` — the value returned by `homeRowsPagingRequest`.
 *
 * Returns `{ page, rowsCursor, rowsDone }`. A row whose items are all deduped
 * or filtered away is skipped and does not consume a page slot. The cursor
 * carries the registry frontier (a position in the static registry order, never
 * an index into this build's row list) and the set of already-emitted item
 * keys, so a later page never repeats a category or a card even when the memo
 * has expired and the row list was rebuilt, or the client's `excludeIds` ring
 * buffer lags. `minRating` filters the Discover registry tail only (the fixed
 * personal rows are exempt); `docLanguage` filters the `documentaries` rail
 * alone.
 */
export function buildHomeRowsPage({ rows, paging = {}, registryLength = null }) {
	const all = Array.isArray(rows) ? rows : [];
	const exclude = Array.isArray(paging.excludeIds) ? new Set(paging.excludeIds) : new Set();
	const minRating = paging.minRating != null && paging.minRating > 0 ? paging.minRating : null;
	const docLanguage = typeof paging.docLanguage === 'string' && paging.docLanguage ? paging.docLanguage : null;
	const cursor = decodeRowsCursor(paging.cursorRaw);
	const emitted = cursor && Array.isArray(cursor.i) ? new Set(cursor.i.filter(key => typeof key === 'string')) : new Set();

	// Partition the built list into fixed personal rows and registry rails keyed
	// by their static registry position. server.mjs tags every rail with its
	// `registryIndex`; a caller that does not (the synthetic unit fixtures) falls
	// back to the rail's order within the tail, which is exact only when no rail
	// is missing from the built list.
	const personalById = new Map();
	let tagged = true;
	for (const row of all) {
		if (!row || typeof row !== 'object') continue;
		const id = String(row.id || '');
		if (!id) continue;
		if (HOME_FIXED_ROW_IDS.includes(id)) { personalById.set(id, row); continue; }
		if (!Number.isInteger(row.registryIndex)) tagged = false;
	}
	const registryByPos = new Map();
	if (tagged) {
		for (const row of all) {
			if (!row || typeof row !== 'object') continue;
			const id = String(row.id || '');
			if (!id || HOME_FIXED_ROW_IDS.includes(id)) continue;
			registryByPos.set(row.registryIndex, row);
		}
	} else {
		let index = 0;
		for (const row of all) {
			if (!row || typeof row !== 'object') continue;
			const id = String(row.id || '');
			if (!id || HOME_FIXED_ROW_IDS.includes(id)) continue;
			registryByPos.set(index++, row);
		}
	}
	const personal = HOME_FIXED_ROWS.map(def => personalById.get(def.id)).filter(Boolean);
	const length = Number.isInteger(registryLength) && registryLength >= 0 ? registryLength : (registryByPos.size ? Math.max(...registryByPos.keys()) + 1 : 0);

	// A cursor always wins: it resumes from its registry frontier with the
	// emitted set it already carries. Without a cursor, `rowsPage` is a
	// deterministic page index — page 0 is the first page, page N starts after N
	// pages — recomputed from the start so it always agrees with the cursor walk.
	let start = 0;
	let firstPage = true;
	if (cursor && Number.isInteger(cursor.p) && cursor.p >= 0) {
		start = cursor.p;
		firstPage = start === 0;
	} else if (Number.isInteger(paging.rowsPage) && paging.rowsPage > 0) {
		for (let pageIndex = 0; pageIndex < paging.rowsPage; pageIndex++) {
			const walked = emitHomePage({ personal, registryByPos, registryLength: length, start, exclude, emitted, minRating, docLanguage, firstPage: pageIndex === 0 });
			start = walked.nextPos;
			if (start >= length) break;
		}
		firstPage = false;
	}

	const { page, nextPos } = emitHomePage({ personal, registryByPos, registryLength: length, start, exclude, emitted, minRating, docLanguage, firstPage });
	const done = nextPos >= length;
	const rowsCursor = done ? null : encodeRowsCursor({ v: CURSOR_VERSION, p: nextPos, i: [...emitted].sort() });
	return { page, rowsCursor, rowsDone: done };
}

/**
 * Shape the recordings count from a successful list read. Never throws: wrap
 * the actual read and a failing source becomes `{ known: false }`.
 * ready + recording + scheduled == everything except failed/cancelled, and the
 * number equals `recorded + scheduled` from the shared snapshot, so the home
 * feed's `{ known, count }` always agrees with `/api/recordings/count`.
 * `localList`/`includeLocal` let the home feed count local recordings too.
 */
export async function recordingsCountResult(read, { localList = null, includeLocal = false } = {}) {
	const result = await recordingsCountSnapshot({ list: read, localList, includeRemote: true, includeLocal });
	if (result.known === false) return { known: false };
	return { known: true, count: result.count };
}
