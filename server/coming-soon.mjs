// Coming Soon reshape (S6) — the pure, side-effect-free half of the
// `/api/coming-soon` rework.
//
// The route keeps its legacy keys (`movies`, `tv`, `sport`) byte-for-byte for
// the phone and web clients that still read them. On top of that it adds three
// mutually-exclusive, exhaustive partitions of the same `movies` + `tv` items
// (`newlyAvailable`, `thisWeek`, `later`) and a bounded sport feed
// (`sportComingUp`) for the TV app's "Sport coming up" row.
//
// This module is deliberately free of HTTP, caching and configuration so it can
// be exercised by node:test with fixtures and a fixed clock, exactly like
// home-rows.mjs.

// Sport is bounded to the next 48 hours and at most this many fixtures, keeping
// the 60-minute live grace already shipped by the all-sports source (a fixture
// that kicked off up to an hour ago is still "on" and stays in the feed).
export const SPORT_COMING_UP_HOURS = 48;
export const SPORT_COMING_UP_MAX = 12;
export const SPORT_LIVE_GRACE_MS = 60 * 60 * 1000;
// Each release partition is one bounded rail; it is capped like the other
// Coming Soon rails so the page never grows without bound.
export const COMING_BUCKET_MAX = 12;

const byDateThenTitle = (a, b) => {
	const ad = Date.parse(a?.date);
	const bd = Date.parse(b?.date);
	if (Number.isFinite(ad) && Number.isFinite(bd)) return ad - bd || String(a.title ?? '').localeCompare(String(b.title ?? ''));
	if (Number.isFinite(ad)) return -1;
	if (Number.isFinite(bd)) return 1;
	return String(a.title ?? '').localeCompare(String(b.title ?? ''));
};
// Newest first: same title tie-break and "dated before undated" rules as the
// ascending sort, only the release-date direction flips.
const byDateThenTitleDesc = (a, b) => {
	const ad = Date.parse(a?.date);
	const bd = Date.parse(b?.date);
	if (Number.isFinite(ad) && Number.isFinite(bd)) return bd - ad || String(a.title ?? '').localeCompare(String(b.title ?? ''));
	if (Number.isFinite(ad)) return -1;
	if (Number.isFinite(bd)) return 1;
	return String(a.title ?? '').localeCompare(String(b.title ?? ''));
};

/**
 * Split the combined `movies` + `tv` items into three buckets. Every item lands
 * in exactly one bucket (disjoint), keyed on the two fields the feed already
 * carries: `released` and `library` (a verified local-library link). Each
 * bucket is capped at `COMING_BUCKET_MAX`, so the cap narrows a rail without
 * ever moving a title between buckets.
 *
 *   newlyAvailable — released AND playable: it arrived and this household can
 *                    actually watch it now. Newest first.
 *   thisWeek       — not yet released: arriving within the forward window.
 *                    Soonest first.
 *   later          — released but not (yet) playable here: it arrived but there
 *                    is no verified local copy. "Later" means "later for this
 *                    household", NOT "later this month": a title that released
 *                    weeks ago but has no library link still lands here, not in
 *                    thisWeek. Soonest first.
 *
 * `library` is the same verified playable signal the rest of Coming Soon already
 * uses (resolveComingMatches -> vodLibrary.availability watchId); a title with
 * no library link can never be labelled "newly available".
 */
export function partitionComingSoon({ tv = [], movies = [] } = {}) {
	const items = [...(Array.isArray(movies) ? movies : []), ...(Array.isArray(tv) ? tv : [])];
	const newlyAvailable = [];
	const thisWeek = [];
	const later = [];
	for (const item of items) {
		if (!item || typeof item !== 'object') continue;
		const playable = item.library != null && typeof item.library === 'object';
		if (item.released === true && playable) newlyAvailable.push(item);
		else if (item.released !== true) thisWeek.push(item);
		else later.push(item);
	}
	return {
		newlyAvailable: newlyAvailable.sort(byDateThenTitleDesc).slice(0, COMING_BUCKET_MAX),
		thisWeek: thisWeek.sort(byDateThenTitle).slice(0, COMING_BUCKET_MAX),
		later: later.sort(byDateThenTitle).slice(0, COMING_BUCKET_MAX)
	};
}

/**
 * Bound the (already merged, settings-filtered) sport rail to the next 48 hours,
 * keeping the 60-minute live grace, and cap it. The cap applies to the final
 * list — after the 48h window and the grace filter — so it never counts a
 * fixture that was dropped for being too old or too far away. Items are kept in
 * kick-off order (soonest first).
 */
export function sportComingUp(items, now = Date.now()) {
	const start = now - SPORT_LIVE_GRACE_MS;
	const end = now + SPORT_COMING_UP_HOURS * 3600000;
	const kept = [];
	for (const item of Array.isArray(items) ? items : []) {
		if (!item || typeof item !== 'object') continue;
		const time = Date.parse(item.date);
		if (!Number.isFinite(time)) continue;
		if (time < start || time > end) continue;
		kept.push(item);
	}
	kept.sort(byDateThenTitle);
	return kept.slice(0, SPORT_COMING_UP_MAX);
}

/**
 * Build the full `/api/coming-soon` response object. The legacy keys stay
 * byte-identical (the same `upcoming` object and the same `sport` array the
 * route already returned); the new keys are appended so no existing client's
 * parse changes.
 */
export function comingSoonResponse(upcoming = {}, { sport = [], sportUnavailable = false, sportDisabled = false, now = Date.now() } = {}) {
	const { newlyAvailable, thisWeek, later } = partitionComingSoon(upcoming);
	return {
		...upcoming,
		sport,
		...(sportUnavailable ? { sportUnavailable: true } : {}),
		...(sportDisabled ? { sportDisabled: true } : {}),
		newlyAvailable,
		thisWeek,
		later,
		sportComingUp: sportComingUp(sport, now)
	};
}
