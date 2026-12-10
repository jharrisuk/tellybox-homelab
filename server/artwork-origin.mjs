import { proxyImage as defaultProxyImage } from './image-proxy.mjs';
import { channelLogoUrl, findChannelForArtwork } from './dispatcharr.mjs';
import { hashHue, wrapTitle } from './artwork-text.mjs';
import { tilePng as defaultTilePng } from './artwork-tile.mjs';

const JELLYFIN_ID = /^[a-f0-9-]{32,36}$/i;
const CHANNEL_LOGO = /^\/api\/channels\/logos\/(\d+)\/cache\/$/;
const VOD_LOGO = /^\/api\/vod\/vodlogos\/(\d+)\/cache\/$/;
const TMDB_PATH = /^\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i;
const TVDB_PATH = /^\/banners\/[A-Za-z0-9_./-]+\.(?:jpg|jpeg|png)$/i;

function fail(res, status = 404) {
	if (res.headersSent || res.writableEnded) return;
	res.setHeader('Cache-Control', 'no-store');
	res.status(status).json({ error: status === 413 ? 'Artwork is too large.' : status === 504 ? 'Artwork request timed out.' : 'Artwork is not available.' });
}

// A channel with no logo at all (the provider publishes none for the TorrentDay
// 24/7 and music channels) used to 404 and render as a broken image in every
// client. Serve a deterministic tile instead: same size as a poster, colour
// derived from the name so a grid looks intentional, title wrapped to three
// lines. Pure and side-effect free so it can be tested directly. The hue and
// wrap rules live in artwork-text.mjs, shared with the PNG tile renderer.
const PLACEHOLDER_W = 400;
const PLACEHOLDER_H = 600;

function xmlEscape(value) {
	return String(value)
		.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function placeholderArtwork(name, { group = '', width = PLACEHOLDER_W, height = PLACEHOLDER_H } = {}) {
	const title = String(name || '').trim() || 'Tellybox';
	const hue = hashHue(title);
	const lines = wrapTitle(title, 16, 3);
	const lineHeight = 44;
	const startY = height / 2 - ((lines.length - 1) * lineHeight) / 2 + 6;
	const tspans = lines.map((line, index) =>
		`<tspan x="${width / 2}" y="${(startY + index * lineHeight).toFixed(1)}">${xmlEscape(line)}</tspan>`).join('');
	const label = group ? xmlEscape(String(group).toUpperCase().slice(0, 28)) : '';
	return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${xmlEscape(title)}">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="0.6" y2="1">
<stop offset="0" stop-color="hsl(${hue} 30% 17%)"/>
<stop offset="1" stop-color="hsl(${(hue + 24) % 360} 34% 9%)"/>
</linearGradient>
<radialGradient id="glow" cx="0.5" cy="0.36" r="0.62">
<stop offset="0" stop-color="hsl(${hue} 40% 46%)" stop-opacity="0.30"/>
<stop offset="1" stop-color="hsl(${hue} 40% 46%)" stop-opacity="0"/>
</radialGradient>
</defs>
<rect width="${width}" height="${height}" fill="url(#bg)"/>
<rect width="${width}" height="${height}" fill="url(#glow)"/>
<text text-anchor="middle" font-family="Inter, Segoe UI, Helvetica, Arial, sans-serif" font-size="34" font-weight="600" letter-spacing="-0.2" fill="#f5f5f2" fill-opacity="0.95">${tspans}</text>
${label ? `<text x="${width / 2}" y="${height - 40}" text-anchor="middle" font-family="Inter, Segoe UI, Helvetica, Arial, sans-serif" font-size="13" letter-spacing="2.2" fill="#f5f5f2" fill-opacity="0.42">${label}</text>` : ''}
</svg>
`;
}

export function createArtworkOrigin({
	cdn, upstream, headers, dispatcharr, vodLibrary, proxyImage = defaultProxyImage, tilePng = defaultTilePng, now = Date.now,
} = {}) {
	return async function handleArtworkOrigin(req, res) {
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Cache-Control', 'no-store');
		if (!['GET', 'HEAD'].includes(req.method)) return fail(res, 405);
		if (!cdn?.enabled) return fail(res, 404);
		const payload = cdn.verify(req.params.token);
		if (!payload) return fail(res, 404);
		if (!/^image\.(?:jpg|jpeg|png|webp)$/i.test(String(req.params.name || ''))) return fail(res, 404);
		// A signed URL is a capability that ends at the token expiry. Never send a
		// year-long public cache header from the origin; the edge keeps its own
		// separate internal cache. A direct origin response is private to one
		// client and expires no later than the ticket.
		const remaining = Math.max(0, Math.floor((Number(payload.e) - now()) / 1000));
		const cache = `private, max-age=${remaining}, must-revalidate`;
		try {
			if (payload.p === 'jellyfin') {
				if (!JELLYFIN_ID.test(payload.i) || !['Primary', 'Backdrop'].includes(payload.k)) return fail(res, 404);
				const url = new URL(`/Items/${payload.i}/Images/${payload.k}?maxWidth=${payload.w}&quality=85&tag=${encodeURIComponent(payload.t)}`, upstream);
				return await proxyImage(res, { url, headers: headers(), maxBytes: 10 * 1024 * 1024,
					allow: /^image\//i, cache, timeoutMs: 10000,
					fallbackType: 'image/jpeg', label: 'CDN library artwork' });
			}
			if (payload.p === 'tmdb') {
				if (!TMDB_PATH.test(payload.x)) return fail(res, 404);
				const size = payload.k === 'backdrop' ? 'w1280' : 'w500';
				const url = `https://image.tmdb.org/t/p/${size}${payload.x}`;
				return await proxyImage(res, { url, maxBytes: 5 * 1024 * 1024,
					allow: /^image\/(?:png|jpeg|webp)(?:;|$)/i, cache,
					timeoutMs: 10000, label: 'CDN TMDB artwork' });
			}
			if (payload.p === 'tvdb') {
				if (!TVDB_PATH.test(payload.x)) return fail(res, 404);
				const url = `https://artworks.thetvdb.com${payload.x}`;
				return await proxyImage(res, { url, maxBytes: 5 * 1024 * 1024,
					allow: /^image\/(?:png|jpeg)(?:;|$)/i, cache,
					timeoutMs: 10000, label: 'CDN TVDB artwork' });
			}
			if (payload.p === 'dispatcharr-channel') {
				// Resolve exactly the way the live channel-image route does, and
				// keep its provider-logo fallback. Dispatcharr's own logo cache
				// refuses many provider images, so proxying only that URL 404s
				// even though the channel has artwork.
				const channel = findChannelForArtwork(await dispatcharr.channels(), payload.i);
				if (!channel) return fail(res, 404);
				const cached = channelLogoUrl(channel, dispatcharr.origin);
				const fallback = channel.sourceLogo && typeof dispatcharr.providerLogo === 'function'
					? dispatcharr.providerLogo(channel.sourceLogo) : '';
				// A cached path that Dispatcharr is known to fail is unusable too,
				// so a remote client gets the same tile the direct route serves
				// instead of a signed URL that 404s.
				const unhealthy = channel.logo && typeof dispatcharr.logoAvailable === 'function'
					&& !dispatcharr.logoAvailable(channel.logo);
				const target = fallback || (unhealthy ? '' : cached);
				if (!target) {
					// No provider logo and no cached logo: serve a generated tile
					// rather than a 404, so the card looks deliberate everywhere.
					// PNG first: remote phone and TV clients decode artwork with
					// BitmapFactory, which has no SVG codec. The SVG placeholder
					// stays as the fallback when the renderer cannot deliver.
					res.setHeader('Cache-Control', cache);
					const png = await tilePng(channel.name, { group: channel.group });
					if (png) {
						res.setHeader('Content-Type', 'image/png');
						if (req.method === 'HEAD') return res.end();
						return res.send(png);
					}
					const svg = placeholderArtwork(channel.name, { group: channel.group });
					res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
					if (req.method === 'HEAD') return res.end();
					return res.send(svg);
				}
				return await proxyImage(res, { url: target, maxBytes: 3 * 1024 * 1024,
					allow: /^image\/(?:png|jpeg|webp|gif)(?:;|$)/i, cache,
					timeoutMs: 10000, label: 'CDN channel artwork' });
			}
			if (payload.p === 'dispatcharr-vod') {
				const raw = await vodLibrary.raw(`dispatch-${payload.k}-${payload.i}`);
				const logo = Number(raw?.data?.logo?.id);
				// Same staleness rule as channels: a valid ticket for an item that
				// still exists serves its current logo.
				if (!Number.isSafeInteger(logo) || logo <= 0) return fail(res, 404);
				const url = new URL(`/api/vod/vodlogos/${logo}/cache/`, dispatcharr.origin);
				const match = VOD_LOGO.exec(url.pathname);
				if (!match || Number(match[1]) !== logo) return fail(res, 404);
				return await proxyImage(res, { url, maxBytes: 3 * 1024 * 1024,
					allow: /^image\/(?:png|jpeg|webp|gif)(?:;|$)/i, cache,
					timeoutMs: 10000, label: 'CDN catalogue artwork' });
			}
			return fail(res, 404);
		} catch (error) {
			// Never turn a provider failure into a cacheable response.
			const status = error?.name === 'TimeoutError' ? 504 : 502;
			return fail(res, status);
		}
	};
}
