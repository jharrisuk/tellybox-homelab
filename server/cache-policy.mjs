/**
 * Browser cache policy for the static web shell.
 *
 * The server-wide default is still `no-store`: APIs and anything behind the
 * viewer gate keep that. This module only names the exceptions, and it keeps
 * them deliberately narrow:
 *
 * - A static file may be cached for a year and marked `immutable` **only**
 *   when its URL carries a version: a `?v=` query value or a version segment
 *   in the file name (`home-124.css`). An unversioned file is revalidated with
 *   its ETag before reuse.
 * - HTML is always `no-cache`; it is the entry point that names the current
 *   version of everything else and must never be pinned.
 * - Assets served **after** the viewer gate are `private`, never `public`. The
 *   response is the same bytes for every authenticated viewer, but an
 *   unauthenticated request is a 401; a shared cache in front of the tunnel
 *   must not be allowed to serve a cached 200 without a session. `private`
 *   keeps the browser cache (including `immutable`) while excluding shared
 *   caches.
 * - Assets genuinely served before the gate (login stylesheet, logos) and
 *   assets published to the public CDN may stay `public`. Call sites pass
 *   `publiclyCacheable: true` explicitly; the default is private.
 *
 * API and image responses never pass through this module.
 */

const STATIC_EXTENSION = /\.(?:js|mjs|css|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|otf|map)$/i;
// `home-124.css`, `player-2.js`: the version is part of the address.
const NAMED_VERSION = /-[0-9]{2,}(?:\.[a-z0-9]+)?\.(?:css|js|mjs)$/i;
const VERSION_VALUE = /^[A-Za-z0-9._~-]{1,64}$/;

// Public variants: only for pre-gate files (login page assets) and the public
// CDN packager. A versioned file can be pinned for a year; an unversioned one
// still revalidates.
export const IMMUTABLE = 'public, max-age=31536000, immutable';
export const STATIC_REVALIDATE = 'max-age=0, must-revalidate';

// Private variants: every static response that sits behind the viewer gate.
// Browser caches keep the same lifetime; shared caches must not store it.
export const PRIVATE_IMMUTABLE = 'private, max-age=31536000, immutable';
export const PRIVATE_STATIC_REVALIDATE = 'private, max-age=0, must-revalidate';

// `no-cache` is the equivalent revalidation directive for HTML shells, which
// are named entry points rather than files with an extension.
export const REVALIDATE = 'no-cache';

export const HTML_ROUTES = Object.freeze(new Set([
	'/', '/index.html',
	'/activity', '/activity.html',
	'/settings', '/settings.html',
	'/discover', '/discover.html',
	'/coming-soon', '/coming-soon.html',
	'/search', '/search.html',
	'/apps', '/apps.html',
	'/preferences', '/preferences.html',
	'/legal', '/legal.html',
	'/login', '/login.html',
	'/agent', '/agent.html',
	'/purge', '/purge.html',
]));

function searchOf(url) {
	const value = String(url || '');
	const at = value.indexOf('?');
	return at === -1 ? '' : value.slice(at);
}

/** A version query that is safe to treat as an address, not a data channel. */
export function hasVersionQuery(pathname, search = '') {
	try {
		const url = new URL(String(pathname || '/') + searchOf(search), 'http://cache.invalid');
		const values = url.searchParams.getAll('v');
		return values.length === 1 && VERSION_VALUE.test(values[0]);
	} catch {
		return false;
	}
}

export function isVersionedStatic(pathname, search = '') {
	const path = String(pathname || '');
	return hasVersionQuery(path, search) || NAMED_VERSION.test(path);
}

/**
 * Cache-Control for a static file request, or null when this module should not
 * touch it (HTML, APIs, media, anything without a static-file extension).
 *
 * Defaults to the private variants because the normal caller is the post-gate
 * static handler. Pre-gate call sites must opt in with `publiclyCacheable`.
 */
export function staticCacheControl(pathname, search = '', { publiclyCacheable = false } = {}) {
	const path = String(pathname || '');
	if (!STATIC_EXTENSION.test(path)) return null;
	if (isVersionedStatic(path, search)) return publiclyCacheable ? IMMUTABLE : PRIVATE_IMMUTABLE;
	return publiclyCacheable ? STATIC_REVALIDATE : PRIVATE_STATIC_REVALIDATE;
}

/** Cache-Control for a page shell. Only the fixed HTML entry points qualify. */
export function pageCacheControl(pathname) {
	const path = String(pathname || '');
	if (HTML_ROUTES.has(path) || path.toLowerCase().endsWith('.html')) return REVALIDATE;
	return null;
}

/**
 * Set the static-file policy before `express.static` runs. `send` does not
 * overwrite a Cache-Control header that is already present, so this replaces
 * the auth-wide no-store without touching route logic. Private by default;
 * only a pre-gate mount should pass `publiclyCacheable: true`.
 */
export function staticCachePolicy({ publiclyCacheable = false } = {}) {
	return function staticCache(req, res, next) {
		if (!['GET', 'HEAD'].includes(req.method)) return next();
		const control = staticCacheControl(req.path, req.url, { publiclyCacheable });
		if (control) res.setHeader('Cache-Control', control);
		next();
	};
}

/** Set the HTML policy before the page shells are served. */
export function pageCachePolicy() {
	return function pageCache(req, res, next) {
		if (!['GET', 'HEAD'].includes(req.method)) return next();
		const control = pageCacheControl(req.path);
		if (control) res.setHeader('Cache-Control', control);
		next();
	};
}
