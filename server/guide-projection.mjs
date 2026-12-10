// Call only after applying display and viewer policy. The default contract is
// unchanged. A grid needs the current programme through the last TV look-ahead page (eight hours);
// allow an extra half hour for clock alignment and warm reuse. A channel
// request returns its full visible schedule, including later days.
export function guideGridStart(now) {
	return Math.floor(now / 1800000) * 1800000;
}

export function projectGuide(guide, query, now = Date.now()) {
	if (!Array.isArray(guide?.channels)) return guide;
	if (typeof query.channel === 'string') {
		return { channels: guide.channels.filter(channel => channel.Id === query.channel) };
	}
	if (query.window !== 'grid') return guide;
	const from = guideGridStart(now);
	const until = now + 8.5 * 3600000;
	return {
		...guide,
		channels: guide.channels.map(channel => ({
			...channel,
			programmes: channel.programmes.filter(p => Date.parse(p.EndDate) > from && Date.parse(p.StartDate) < until)
		})),
		gridUntil: until
	};
}
