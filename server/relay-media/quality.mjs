// Shared relay quality contract. Live/nonstop and streamed VOD default to
// 20 Mbps; recordings and catch-up keep the established 8 Mbps default.
// Explicit values must be one of the supported rungs. An absent value
// preserves the caller's prior rung when it is valid, so a seek/replacement
// does not silently reset quality.
//
// 0 is the Original rung: copy at the source bitrate when the client can decode
// it, otherwise the player falls back to the mode default. Clients label 0 as
// "Original", never "0 Mbps". relayQualityLabel() is the shared spelling of
// that contract for server-side diagnostics.
export const RELAY_QUALITY_RUNGS = Object.freeze([0, 2000000, 4000000, 8000000, 20000000, 80000000]);

export function relayQualityDefault(mode) {
	return ['live', 'nonstop', 'vod'].includes(mode) ? 20000000 : 8000000;
}

export function relayQualityLabel(value) {
	const number = Number(value);
	if (number === 0) return 'Original';
	if (RELAY_QUALITY_RUNGS.includes(number)) return `${number / 1e6} Mbps`;
	return '';
}

export function normalizeRelayQuality(mode, requested, fallback) {
	const explicit = requested !== undefined && requested !== null && requested !== '';
	const value = explicit ? Number(requested) : NaN;
	// Original needs a copy/remux path. Catch-up always transcodes, so 0 falls
	// back to its mode default instead of claiming a copy that cannot happen.
	const originalMode = ['live', 'nonstop', 'vod', 'recording'].includes(mode);
	if (value === 0) return originalMode ? 0 : relayQualityDefault(mode);
	if (RELAY_QUALITY_RUNGS.includes(value)) return value;
	if (!explicit) {
		const priorExplicit = fallback !== undefined && fallback !== null && fallback !== '';
		const prior = priorExplicit ? Number(fallback) : NaN;
		if (prior === 0) return originalMode ? 0 : relayQualityDefault(mode);
		if (RELAY_QUALITY_RUNGS.includes(prior)) return prior;
	}
	return relayQualityDefault(mode);
}
