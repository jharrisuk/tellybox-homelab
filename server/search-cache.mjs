/**
 * Bounded in-process cache for public catalogue search.
 *
 * `GET /api/search?q=` re-walks the merged catalogue on every request and is
 * the slowest interactive endpoint in the measured baseline (~2.6 s). The
 * response is a pure function of the query parameters and the catalogue: the
 * route calls `globalSearch(query)` and never passes the request, the viewer,
 * an account, a capability or an authorization decision. This cache therefore
 * stores only that public shape.
 *
 * The safety rule is explicit rather than assumed: `set()` requires
 * `shared: true`. A caller that built a response from viewer state passes
 * `shared: false` (the default) and nothing is stored, so one viewer's result
 * can never be served to another. The key is derived from the normalised query
 * only — q, scope, type, page and start — and never from a cookie, token,
 * header, viewer id or IP.
 *
 * The term is lower-cased with `String#toLowerCase`, the same operation the
 * catalogue search uses (`vod-library`/`global-search`), not a locale-sensitive
 * fold. A locale fold can map distinct terms onto the same cache key (for
 * example the Turkish dotted/dotless I) even though the search would treat them
 * as different strings.
 */

export const SEARCH_CACHE_TTL_MS = 60_000;
export const SEARCH_CACHE_MAX = 100;

const SCOPES = new Set(['available', 'more', 'channels', 'episodes']);
const TYPES = new Set(['all', 'movie', 'tv']);
const MAX_TERM = 200;

/**
 * Normalise the parameters that can change a search response into the exact
 * key shape. Unknown parameters are ignored, which is correct because the
 * search handler ignores them too. Returns null for a query this cache must
 * not store (empty term, out-of-range paging).
 */
export function normalizeSearchQuery(query = {}) {
	if (!query || typeof query !== 'object') return null;
	const term = typeof query.q === 'string' ? query.q.trim() : '';
	if (!term || term.length > MAX_TERM) return null;
	const scope = SCOPES.has(query.scope) ? query.scope : 'available';
	const type = TYPES.has(query.type) ? query.type : 'all';
	const page = Number(query.page ?? 1);
	const start = Number(query.start ?? 0);
	if (!Number.isInteger(page) || page < 1 || page > 100) return null;
	if (!Number.isInteger(start) || start < 0 || start > 100000) return null;
	return { q: term.toLowerCase(), scope, type, page, start };
}

export function searchCacheKey(query) {
	const normalized = normalizeSearchQuery(query);
	return normalized ? JSON.stringify(normalized) : '';
}

export function createSearchCache({
	ttlMs = SEARCH_CACHE_TTL_MS,
	maxEntries = SEARCH_CACHE_MAX,
	now = Date.now,
} = {}) {
	const entries = new Map();
	const ttl = Math.max(0, Number(ttlMs) || 0);
	const cap = Math.max(1, Math.floor(Number(maxEntries) || SEARCH_CACHE_MAX));

	const fresh = entry => entry && now() - entry.at < ttl;

	function get(query) {
		const key = searchCacheKey(query);
		if (!key) return undefined;
		const entry = entries.get(key);
		if (!entry) return undefined;
		if (!fresh(entry)) { entries.delete(key); return undefined; }
		// Keep insertion order as a cheap LRU: a hit becomes the newest entry.
		entries.delete(key);
		entries.set(key, entry);
		return entry.value;
	}

	/**
	 * Store a response only when the caller can prove it is viewer-independent.
	 * `shared` is intentionally required: forgetting it fails closed.
	 */
	function set(query, value, { shared = false } = {}) {
		if (shared !== true) return false;
		if (value === undefined) return false;
		const key = searchCacheKey(query);
		if (!key || ttl <= 0) return false;
		entries.delete(key);
		entries.set(key, { at: now(), value });
		while (entries.size > cap) entries.delete(entries.keys().next().value);
		return true;
	}

	function clear() { entries.clear(); }

	return {
		get,
		set,
		clear,
		key: query => searchCacheKey(query),
		get size() { return entries.size; },
		get maxEntries() { return cap; },
		get ttlMs() { return ttl; },
	};
}
