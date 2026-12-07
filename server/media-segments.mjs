import path from 'node:path';
import { jsonStore } from './json-store.mjs';

// Only a confirmed IntroDB 200 may cache an empty answer for a day. Everything
// else (cooldown, transport or Jellyfin failure, absent ids, disabled lookups,
// an unexpected body) is retried on the short TTL so a transient fault can
// never pin "no intro" onto an episode until tomorrow.
const TRANSIENT_TTL = 300000, EMPTY_TTL = 86400000, FOUND_TTL = 7 * 86400000, COOLDOWN = 300000;

// Single-submission markers are common and the owner wants more intros, so one
// is accepted by default. Confidence still has to clear .8, and the client's
// auto-skip keeps its own guards, but a count-1 marker is unreviewed data.
// Homelab materializes services.introdb.minSubmissions as INTRODB_MIN_SUBMISSIONS;
// a plain launch reads the same variable straight from its environment.
function minimumSubmissions() {
	const value = Number(process.env.INTRODB_MIN_SUBMISSIONS);
	return Number.isInteger(value) && value >= 1 && value <= 100 ? value : 1;
}

export function cleanSegments(items, duration) {
	return items.filter(s => ['Intro', 'Recap', 'Outro'].includes(s.type) && Number.isFinite(s.start) && Number.isFinite(s.end)
		&& s.start >= 0 && s.end > s.start + 2 && s.end <= duration && s.end - s.start <= (s.type === 'Intro' ? 300 : 900))
		.sort((a, b) => a.start - b.start).slice(0, 12);
}

export function createMediaSegments({ directory, item, jelly, fetcher = fetch, clock = Date.now }) {
	const cache = jsonStore(path.join(directory, 'media-segments.json'), {}), pending = new Map();
	// Older versions cached "no intro" for a day after a failed or skipped lookup.
	// Those entries carry no `definitive` marker, so drop them on load and let the
	// next request retry; genuine answers, including confirmed no-intro ones, stay.
	const entries = cache.get(); let pruned = false;
	for (const [key, entry] of Object.entries(entries)) {
		if (entry?.definitive === true || (Array.isArray(entry?.value?.segments) && entry.value.segments.length > 0)) continue;
		delete entries[key]; pruned = true;
	}
	if (pruned) cache.save();
	let cooldown = 0;
	async function load(id) {
		const media = await item(id);
		const duration = Number(media.RunTimeTicks) / 1e7;
		if (media.Type !== 'Episode' || !(duration > 0)) return { segments: [], source: 'none' };
		const key = [id, duration, media.ProviderIds?.Imdb || '', media.ParentIndexNumber, media.IndexNumber].join(':');
		const saved = cache.get()[key]; if (saved?.until > clock()) return saved.value;
		const submissions = minimumSubmissions();
		let segments = [], source = 'none', transient = false;
		if (!id.startsWith('dispatch-')) {
			try {
				const data = await jelly('/MediaSegments/' + encodeURIComponent(id));
				segments = cleanSegments((data.Items || []).map(s => ({ type: s.Type, start: s.StartTicks / 1e7, end: s.EndTicks / 1e7, exact: true })), duration);
				if (segments.length) source = 'Jellyfin';
			} catch { /* An absent plugin or older server must not block playback, but it is not a definitive answer either. */ transient = true; }
		}
		if (!segments.some(s => s.type === 'Intro')) {
			if (process.env.INTRODB_ENABLED === '0') transient = true;
			else if (cooldown > clock()) transient = true;
			else if (!media.SeriesId) transient = true;
			else try {
				const series = await item(media.SeriesId), imdb = series?.ProviderIds?.Imdb;
				if (!/^tt\d{5,12}$/.test(imdb || '') || !Number.isInteger(media.ParentIndexNumber) || !Number.isInteger(media.IndexNumber)) transient = true;
				else {
					const url = new URL('https://api.introdb.app/segments');
					url.search = new URLSearchParams({ imdb_id: imdb, season: media.ParentIndexNumber, episode: media.IndexNumber });
					const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
					if (response.status === 429) { cooldown = clock() + COOLDOWN; transient = true; }
					else if (!response.ok) transient = true;
					else {
						const text = await response.text(); if (text.length > 64000) throw Error('Oversized response');
						const data = JSON.parse(text);
						if (data?.imdb_id !== imdb || Number(data.season) !== media.ParentIndexNumber || Number(data.episode) !== media.IndexNumber) transient = true;
						else {
							const fallback = cleanSegments(['intro', 'recap', 'outro'].flatMap(type => {
								const s = data[type];
								return s && Number(s.confidence) >= .8 && Number(s.submission_count) >= submissions ? [{ type: type[0].toUpperCase() + type.slice(1), start: Number(s.start_sec ?? s.start_ms / 1000), end: Number(s.end_sec ?? s.end_ms / 1000), exact: false }] : [];
							}), duration).filter(s => !segments.some(existing => existing.type === s.type));
							if (fallback.length) { source = segments.length ? 'Jellyfin + IntroDB' : 'IntroDB'; segments = cleanSegments([...segments, ...fallback], duration); }
							// A day-long empty result is only honest when IntroDB explicitly reported no intro.
							else if (data.no_intro !== true || data.intro != null) transient = true;
						}
					}
				}
			} catch { transient = true; }
		}
		const value = { segments, source };
		const record = { until: clock() + (transient ? TRANSIENT_TTL : segments.length ? FOUND_TTL : EMPTY_TTL), value };
		// Only a confirmed IntroDB no-intro may keep an empty answer for a day. The
		// marker also stops a later upgrade from pruning a genuine answer as legacy.
		if (!transient && !segments.length) record.definitive = true;
		cache.get()[key] = record;
		const keys = Object.keys(cache.get()); for (const k of keys.slice(0, Math.max(0, keys.length - 3000))) delete cache.get()[k];
		cache.save(); return value;
	}
	return { get(id) { if (!pending.has(id)) pending.set(id, load(id).finally(() => pending.delete(id))); return pending.get(id); } };
}
