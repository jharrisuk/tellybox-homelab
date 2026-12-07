// Shared deterministic text helpers for generated channel artwork tiles.
// Both the SVG placeholder (artwork-origin.mjs) and the PNG tile renderer
// (artwork-tile.mjs) must agree on hue and line wrapping, so the rules live
// here once instead of drifting apart.

export function hashHue(text) {
	let hash = 0;
	for (const ch of String(text)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
	return hash % 360;
}

export function wrapTitle(title, maxChars = 16, maxLines = 3) {
	const words = String(title).trim().split(/\s+/).filter(Boolean);
	const lines = [];
	let current = '';
	for (const word of words) {
		const candidate = current ? current + ' ' + word : word;
		if (candidate.length <= maxChars) current = candidate;
		else { if (current) lines.push(current); current = word.length > maxChars ? word.slice(0, maxChars) : word; }
		if (lines.length === maxLines) break;
	}
	if (current && lines.length < maxLines) lines.push(current);
	if (lines.length === maxLines) {
		const used = lines.join(' ').split(/\s+/).length;
		if (used < words.length) {
			let last = lines[maxLines - 1];
			if (last.length > maxChars - 1) last = last.slice(0, maxChars - 1);
			lines[maxLines - 1] = last.replace(/[\s.,:;!?-]+$/, '') + '\u2026';
		}
	}
	return lines.length ? lines : [''];
}
