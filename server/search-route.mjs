import { normalizeSearchQuery } from './search-cache.mjs';

/** Browser cache for a public, viewer-independent search response. */
export const SEARCH_CACHE_CONTROL = 'private, max-age=60';

/**
 * `GET /api/search` handler.
 *
 * The search function is deliberately called with the query object only. It
 * never receives the request, the viewer, an account or a capability, so the
 * response cannot vary by who asked. That property is what makes a short
 * server-side memo safe; a caller that ever builds a viewer-scoped result must
 * use `cache.set(query, value, { shared: false })`, which fails closed.
 *
 * The HTTP cache directive is `private` even for this public result: the
 * endpoint sits behind the viewer gate, so a shared proxy must not reuse it
 * across sessions.
 */
export function createSearchHandler({ search, cache, normalizeQuery = normalizeSearchQuery } = {}) {
	if (typeof search !== 'function') throw new TypeError('search is required');
	if (!cache || typeof cache.get !== 'function' || typeof cache.set !== 'function') throw new TypeError('cache is required');
	return async function searchHandler(req, res) {
		const publicQuery = normalizeQuery(req.query) !== null;
		const hit = publicQuery ? cache.get(req.query) : undefined;
		if (hit !== undefined) {
			res.set('Cache-Control', SEARCH_CACHE_CONTROL);
			res.set('X-Tellybox-Search-Cache', 'hit');
			return res.json(hit);
		}
		const value = await search(req.query);
		if (publicQuery) cache.set(req.query, value, { shared: true });
		res.set('Cache-Control', publicQuery ? SEARCH_CACHE_CONTROL : 'no-store');
		res.set('X-Tellybox-Search-Cache', 'miss');
		res.json(value);
	};
}
