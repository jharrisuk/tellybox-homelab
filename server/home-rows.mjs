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

export const HOME_ROWS_PER_PAGE = 4;
export const HOME_ROW_ITEMS = 12;
export const EXCLUDE_IDS_CAP = 200;
export const HOME_PAGE_MAX = 1000;
// Bounded safety cap on the emitted-item set carried inside the cursor, so a
// hostile/very large cursor can never grow unbounded.
const CURSOR_EMITTED_CAP = 5000;
// A cursor is only ever valid for this format version.
const CURSOR_VERSION = 1;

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
 * Normalise the two contract item fields that may or may not exist yet.
 * `originalLanguage` is passed through when present and null otherwise; items
 * without it are never dropped (the filter can only act on what is known).
 */
export function homeCardView(item) {
	if (!item || typeof item !== 'object') return item;
	const rating = Number(item.rating);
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

function dedupeAndSlice(items, { exclude, emitted, minRating, docLanguage }) {
	if (!Array.isArray(items)) return [];
	const out = [];
	for (const item of items) {
		const view = homeCardView(item);
		const key = homeRowsItemKey(view);
		if (!key || emitted.has(key)) continue;
		if (isExcluded(view, exclude)) continue;
		if (minRating != null && minRating > 0 && Number.isFinite(view.rating) && view.rating < minRating) continue;
		if (docLanguage && typeof view.originalLanguage === 'string' && view.originalLanguage
			&& view.originalLanguage.toLowerCase() !== docLanguage) continue;
		out.push(view);
		emitted.add(key);
		if (out.length >= HOME_ROW_ITEMS) break;
	}
	return out;
}

/**
 * Turn a fully-built, ordered row list into one page.
 *
 * `rows` — ordered array of `{ id, title, subLabel?, seeAll?, items }`.
 * `paging` — the value returned by `homeRowsPagingRequest`.
 *
 * Returns `{ page, rowsCursor, rowsDone }`. A row whose items are all deduped
 * or filtered away is skipped and does not consume a page slot. The cursor
 * carries the registry frontier and the set of already-emitted item keys, so a
 * later page never repeats a category or a card even when the client's
 * `excludeIds` ring buffer lags.
 */
export function buildHomeRowsPage({ rows, paging = {} }) {
	const all = Array.isArray(rows) ? rows : [];
	const exclude = Array.isArray(paging.excludeIds) ? new Set(paging.excludeIds) : new Set();
	const minRating = paging.minRating != null && paging.minRating > 0 ? paging.minRating : null;
	const docLanguage = typeof paging.docLanguage === 'string' && paging.docLanguage ? paging.docLanguage : null;
	const cursor = decodeRowsCursor(paging.cursorRaw);
	const start = cursor && Number.isInteger(cursor.p) && cursor.p >= 0 ? cursor.p : 0;
	const emitted = cursor && Array.isArray(cursor.i) ? new Set(cursor.i.filter(key => typeof key === 'string')) : new Set();

	const page = [];
	let index = start;
	for (; index < all.length && page.length < HOME_ROWS_PER_PAGE; index++) {
		const row = all[index];
		if (!row || typeof row !== 'object') continue;
		const id = String(row.id || '');
		if (!id) continue;
		const items = dedupeAndSlice(row.items, { exclude, emitted, minRating, docLanguage });
		if (!items.length) continue; // all deduped/filtered: skipped, no page slot
		page.push({
			id,
			title: row.title != null && row.title !== '' ? String(row.title) : id,
			...(row.subLabel != null && row.subLabel !== '' ? { subLabel: String(row.subLabel) } : {}),
			...(row.seeAll != null && row.seeAll !== '' ? { seeAll: String(row.seeAll) } : {}),
			items
		});
	}
	const done = index >= all.length;
	const rowsCursor = done ? null : encodeRowsCursor({ v: CURSOR_VERSION, p: index, i: [...emitted].sort() });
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
