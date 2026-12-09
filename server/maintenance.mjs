import fs from 'node:fs';
import path from 'node:path';

/**
 * Maintenance mode.
 *
 * One small JSON file is the switch. The middleware is registered after the
 * auth gate so an administrator can always get back in and turn it off; the
 * CLI can flip the file when the server itself is unhealthy.
 *
 * A scheduled maintenance window is the same switch plus `startsAt`: while
 * `enabled` is true and `startsAt` is still in the future, requests are served
 * normally and viewers see a countdown. At `startsAt` the gate becomes active.
 * `startsAt` of 0 (or absent) keeps the original immediate behaviour.
 *
 * Scope: "local" means requests the installation classifies as local or home;
 * "remote" means everything else; "both" means everyone.
 */
export const MAINTENANCE_MESSAGE = 'Tellybox is down for maintenance. It will be back shortly.';
// The default sentence shown inside the page paragraph. A custom message
// replaces this sentence, not the page heading.
export const MAINTENANCE_SHORT_MESSAGE = 'It will be back shortly.';
export const MAX_MESSAGE_LENGTH = 300;
// A warning can be armed at most a week ahead. That is also comfortably inside
// the largest delay Node's setTimeout accepts.
export const MAX_WARNING_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const SCOPES = new Set(['local', 'remote', 'both']);

// Assets the maintenance page itself needs. They must stay reachable while the
// rest of the site is refused, otherwise the page renders unstyled or without
// its logo.
const PAGE_ASSETS = new Set([
	'/style.css', '/tellybox-logo.png', '/tellybox-wordmark.png', '/tellybox-logo.webp', '/tellybox-mark.svg',
	'/icon.svg', '/asset-fallback.js'
]);
const ALWAYS_OPEN = new Set([
	'/api/maintenance', '/api/auth/status', '/api/version', '/health', '/login', '/settings'
]);

function messageText(value) {
	if (typeof value !== 'string') return '';
	// Plain text only: strip control characters and normalise stray runs of
	// whitespace, then keep the published 300-character ceiling.
	return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_LENGTH);
}

function normalise(value) {
	const scope = SCOPES.has(value?.scope) ? value.scope : 'both';
	const enabled = value?.enabled === true;
	const raw = Number(value?.startsAt);
	// A disabled switch clears its schedule. A past timestamp is kept so a file
	// edited by hand (or a clock that moved) reads as active, never as a
	// warning that can never fire.
	const startsAt = enabled && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
	return {
		enabled,
		scope,
		startsAt,
		message: messageText(value?.message),
		updatedAt: Number.isFinite(Number(value?.updatedAt)) ? Number(value.updatedAt) : 0,
		updatedBy: typeof value?.updatedBy === 'string' ? value.updatedBy.slice(0, 120) : '',
	};
}

export function scopeApplies(scope, kind) {
	return scope === 'both' || scope === kind;
}

/** The sessions a window covers, given the existing local/home classification. */
export function sessionsForScope(sessions, scope, isHome = () => false) {
	const kindOf = session => (isHome(session) ? 'local' : 'remote');
	return [...sessions].filter(session => scopeApplies(scope, kindOf(session)));
}

/** The public API shape. `active` is the only answer to "should requests be refused". */
export function publicState(state, now = Date.now()) {
	const enabled = state?.enabled === true;
	const startsAt = enabled && Number.isFinite(Number(state?.startsAt)) ? Math.max(0, Number(state.startsAt)) : 0;
	const active = enabled && (startsAt === 0 || now >= startsAt);
	return {
		enabled,
		active,
		scope: SCOPES.has(state?.scope) ? state.scope : 'both',
		startsAt,
		remainingMs: enabled && startsAt > now ? startsAt - now : 0,
		message: messageText(state?.message) || MAINTENANCE_MESSAGE,
		updatedAt: Number.isFinite(Number(state?.updatedAt)) ? Number(state.updatedAt) : 0,
	};
}

/**
 * The same public shape, plus whether this caller is inside the window's scope.
 * `kind` is the caller classification the gate itself uses ("local" or
 * "remote"), so the status answer and the refusal can never disagree.
 */
export function publicStateForCaller(state, kind, now = Date.now()) {
	const view = publicState(state, now);
	return { ...view, applies: scopeApplies(view.scope, kind) };
}

/**
 * Validate a write from the settings UI or the API. A scheduled window must be
 * a finite future timestamp within a week; 0 or absent means "start now".
 */
export function validateWrite(input, now = Date.now()) {
	const enabled = input?.enabled;
	const scope = input?.scope;
	if (typeof enabled !== 'boolean' || !SCOPES.has(scope)) {
		return { ok: false, error: 'Choose local, remote or both, and whether maintenance is on.' };
	}
	let startsAt = 0;
	if (enabled && input?.startsAt !== undefined && input?.startsAt !== null && input?.startsAt !== 0 && input?.startsAt !== '') {
		const value = Number(input.startsAt);
		if (!Number.isFinite(value) || value <= now) {
			return { ok: false, error: 'Choose a start time in the future, or turn maintenance on now.' };
		}
		if (value > now + MAX_WARNING_MS) {
			return { ok: false, error: 'Maintenance can be scheduled at most 7 days ahead.' };
		}
		startsAt = Math.round(value);
	}
	if (input?.message !== undefined && input?.message !== null && typeof input.message !== 'string') {
		return { ok: false, error: 'The maintenance message must be plain text.' };
	}
	if (typeof input?.message === 'string' && input.message.trim().length > MAX_MESSAGE_LENGTH) {
		return { ok: false, error: `Keep the maintenance message to ${MAX_MESSAGE_LENGTH} characters or fewer.` };
	}
	return {
		ok: true,
		value: { enabled, scope, startsAt, message: messageText(input?.message) },
	};
}

function escapeHtml(value) {
	return String(value).replace(/[&<>"']/g, character => ({
		'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
	}[character]));
}

function page(state) {
	// The shipped CSP forbids inline styles, so the page reuses the site
	// stylesheet and a small set of classes appended to style.css.
	const sentence = escapeHtml(messageText(state?.message) || MAINTENANCE_SHORT_MESSAGE);
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Maintenance · Tellybox</title><link rel="stylesheet" href="/style.css"></head><body class="maintenance-page"><main><img class="maintenance-mark" src="/tellybox-wordmark.png" alt="Tellybox"><h1>Tellybox is down for maintenance</h1><p>${sentence}</p><a class="button primary" href="/">Try again</a></main></body></html>`;
}

export function createMaintenance({
	directory,
	clock = Date.now,
	onActivate,
	schedule = (fn, delay) => {
		const timer = setTimeout(fn, delay);
		timer.unref?.();
		return timer;
	},
	cancel = clearTimeout,
} = {}) {
	const file = path.join(directory, 'maintenance.json');
	let cache = null;
	let timer = null;

	function read() {
		try {
			const stat = fs.statSync(file);
			if (cache && cache.mtimeMs === stat.mtimeMs) return cache.value;
			const value = normalise(JSON.parse(fs.readFileSync(file, 'utf8')));
			cache = { mtimeMs: stat.mtimeMs, value };
			return value;
		} catch {
			// Missing or corrupt state is "off", never "on": a broken file must not
			// silently take the installation offline.
			cache = null;
			return normalise(null);
		}
	}

	function clearTimer() {
		if (timer === null) return;
		try { cancel(timer); } catch { /* A timer that already fired needs no cancel. */ }
		timer = null;
	}

	function fire() {
		timer = null;
		const state = read();
		if (!state.enabled || state.startsAt === 0) return;
		// A clock that moved backwards, or a timer clamped to the platform's
		// maximum delay, re-arms for the rest of the window instead of firing
		// early. onActivate is only called once the window is genuinely due.
		if (clock() < state.startsAt) { arm(); return; }
		try { onActivate?.(state); } catch { /* Activation must never crash the server. */ }
	}

	function arm() {
		clearTimer();
		const state = read();
		if (!state.enabled || state.startsAt === 0) return;
		const remaining = state.startsAt - clock();
		if (remaining <= 0) return;
		const handle = schedule(fire, Math.min(remaining, MAX_TIMER_MS));
		timer = handle ?? null;
		handle?.unref?.();
	}

	function write(next, by = '') {
		const value = normalise({ ...next, updatedAt: clock(), updatedBy: by });
		fs.mkdirSync(directory, { recursive: true });
		const tmp = file + '.tmp';
		fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, file);
		cache = null;
		// The timer is derived state: every write replaces it, so turning a
		// window off or moving it later can never leave an old timer behind.
		arm();
		return value;
	}

	function enabledFor(kind) {
		const state = read();
		return publicState(state, clock()).active && scopeApplies(state.scope, kind);
	}

	function respond(req, res, state) {
		res.setHeader('Retry-After', '120');
		res.setHeader('Cache-Control', 'no-store');
		const wantsHtml = String(req.headers.accept || '').includes('text/html');
		if (wantsHtml) {
			res.status(503).type('html').send(page(state));
			return;
		}
		res.status(503).json({ maintenance: true, code: 'MAINTENANCE', message: messageText(state.message) || MAINTENANCE_MESSAGE, scope: state.scope });
	}

	function middleware({ classify, admin }) {
		return function maintenanceGate(req, res, next) {
			const state = read();
			// A warning window serves normally. Only an active window refuses.
			if (!publicState(state, clock()).active) return next();
			if (ALWAYS_OPEN.has(req.path) || PAGE_ASSETS.has(req.path)) return next();
			if (typeof admin === 'function' && admin(req) === true) return next();
			const kind = classify(req) === 'local' ? 'local' : 'remote';
			if (!scopeApplies(state.scope, kind)) return next();
			return respond(req, res, state);
		};
	}

	// Re-arm from the file as soon as the server starts. A warning armed before
	// a restart must still stop playback at its original time.
	arm();

	return {
		read, write, enabledFor, middleware, arm,
		dispose() { clearTimer(); },
		message: MAINTENANCE_MESSAGE,
	};
}
