/*
 * Can this box reach the internet, and can live TV actually start?
 *
 * Both answers already exist elsewhere in the server; this only reports them so
 * the app can hide what cannot possibly work instead of offering dead buttons.
 * Nothing here makes a request of its own.
 *
 * internet: the home-IP probe fetches an external address every 60 s and clears
 *   it to '' when the fetch fails, so a failed probe is a real WAN failure, not
 *   a new probe. When home-IP discovery is not configured the server has no
 *   evidence of an outage, so it says true rather than guessing false.
 * dispatcharr: `connected` is the configured flag and `needsReconnect` means the
 *   sign-in has expired, so live is usable only when configured and not waiting
 *   on a reconnect. Without the live feature the field is false by definition.
 */
export function createUpstreamStatus({ homeNetwork, dispatcharr, isLive = () => false, now = Date.now } = {}) {
	return function upstreamStatus() {
		// A status route must never fail because a monitor did.
		let home = null;
		try { home = homeNetwork?.status?.() ?? null; } catch { home = null; }
		let reachable = false;
		try {
			const live = typeof isLive === 'function' ? Boolean(isLive()) : Boolean(isLive);
			const dispatch = live ? dispatcharr?.status?.() : null;
			reachable = Boolean(dispatch && dispatch.connected && !dispatch.needsReconnect);
		} catch { reachable = false; }
		return {
			internet: home?.enabled ? Boolean(home.active) : true,
			dispatcharr: reachable,
			checkedAt: now()
		};
	};
}
