import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { createPeople, allCapabilities } from './people.mjs';
import { createTelegramLogin } from './telegram-login.mjs';
import { createLoginProtection } from './login-protection.mjs';
import { installAppAccess } from './app-access.mjs';
import { createDeviceLink } from './device-link.mjs';
import { appMarkers, clientOf, platformOf } from './client-identity.mjs';
import { pageCacheControl, staticCacheControl } from './cache-policy.mjs';

const deriveKey = promisify(scrypt);
const cookieName = 'jserver_session';
const lifetime = 30 * 24 * 60 * 60 * 1000;
const digest = value => createHash('sha256').update(value).digest('hex');
const setupPortDefault = 8990;
// Setup accepts loopback and explicit private addresses only. Mirror that
// allowlist so a navigation link is never built for a public host.
const setupPrivateAddresses = new BlockList();
for (const [address, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['127.0.0.0', 8]]) setupPrivateAddresses.addSubnet(address, bits, 'ipv4');
setupPrivateAddresses.addSubnet('fc00::', 7, 'ipv6');
setupPrivateAddresses.addAddress('::1', 'ipv6');

function normalizedSetupHost(value) {
	return String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

// Read the Host header directly. req.hostname can follow X-Forwarded-Host when
// a proxy is trusted, and that must never decide the setup address.
function setupHostFromRequest(req) {
	const match = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(req.get('host') || '');
	if (!match || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) return '';
	return normalizedSetupHost(match[1]);
}

function privateSetupHost(host) {
	if (host === 'localhost') return true;
	const type = isIP(host);
	return Boolean(type) && setupPrivateAddresses.check(host, type === 6 ? 'ipv6' : 'ipv4');
}

// An explicitly configured setup origin is the only source that may carry a
// scheme and port other than plain HTTP on SETUP_PORT.
function configuredSetupOrigin(value) {
	if (typeof value !== 'string' || !value.trim()) return undefined;
	let url;
	try { url = new URL(value.trim()); } catch { return null; }
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
	if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
	return { origin: url.origin, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80) };
}

/**
 * "At home" is a property of the network, not of which of our hostnames was used.
 * The home relay reaches this server under several names; the client address is
 * what actually proves the viewer is home, so any configured public origin is an
 * acceptable carrier.
 */
export function homeOrigins(publicOrigin, aliases) {
	const list = new Set();
	for (const value of [publicOrigin, ...String(aliases || '').split(',')]) {
		const text = String(value || '').trim();
		if (!text) continue;
		try {
			const url = new URL(text);
			if (url.protocol !== 'https:') continue;
			list.add(url.origin);
		} catch { /* ignore malformed aliases */ }
	}
	return list;
}

export function installAuth(app, options) {
	const { directory, publicDirectory, localPort = 8082, publicOrigin = '', localNetworks = [], localHosts = ['localhost', '127.0.0.1'] } = options;
	const passwordPath = path.join(directory, 'password.json');
	const sessionPath = path.join(directory, 'sessions.json');
	const localAddresses = new BlockList();
	for (const network of localNetworks) {
		const [address, bits = '32'] = network.split('/');
		localAddresses.addSubnet(address, Number(bits), isIP(address) === 6 ? 'ipv6' : 'ipv4');
	}
	localAddresses.addSubnet('127.0.0.0', 8, 'ipv4');
	localAddresses.addAddress('::1', 'ipv6');
	const attempts = new Map();
	const responses = new Map();
	const homeTrustedProxies = String(options.homeTrustedProxy || '').split(',').map(value => value.trim()).filter(Boolean);
	const publicHomeOrigins = homeOrigins(publicOrigin, options.publicOriginAliases);
	const audit = options.audit;
	const clock = options.clock || Date.now;
	// Verify does a different amount of work for a real challenge (HMAC plus an
	// attempt-counter save) than for a fake or missing one. A constant floor on
	// every verify response keeps the two indistinguishable by latency.
	const verifyLatencyFloor = Number.isFinite(Number(options.verifyLatencyFloor)) ? Math.max(0, Number(options.verifyLatencyFloor)) : 50;
	let revokeEpoch = 0;
	let busy = 0;
	let changing = false;
	function trustedProxy(req) {
		return (options.trustedProxies || []).includes((req.socket.remoteAddress || '').replace(/^::ffff:/, ''));
	}
	function origin(req) {
		const protocol = trustedProxy(req) && req.get('x-forwarded-proto') === 'https' ? 'https' : req.protocol;
		return `${protocol}://${req.get('host')}`;
	}
	function home(req) {
		const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
		return Boolean(options.homeNetwork && homeTrustedProxies.includes(peer) && trustedProxy(req)
			&& publicOrigin.startsWith('https://') && publicHomeOrigins.has(origin(req))
			&& options.homeNetwork.matches(req.get(options.clientIpHeader || 'cf-connecting-ip')));
	}
	const setupPortValue = Number(options.setupPort ?? process.env.SETUP_PORT ?? setupPortDefault);
	const setupPort = Number.isInteger(setupPortValue) && setupPortValue >= 1 && setupPortValue <= 65535 ? setupPortValue : setupPortDefault;
	const setupPublicOrigin = configuredSetupOrigin(options.setupPublicOrigin ?? process.env.SETUP_PUBLIC_ORIGIN ?? '');
	// A navigation aid only: callers still need the setup administrator session.
	function installation(req) {
		if (setupPublicOrigin === null) return null;
		if (setupPublicOrigin) return { ...setupPublicOrigin };
		const host = setupHostFromRequest(req);
		if (!host || (!privateSetupHost(host) && !localHosts.some(value => normalizedSetupHost(value) === host))) return null;
		return { origin: `http://${isIP(host) === 6 ? '[' + host + ']' : host}:${setupPort}`, port: setupPort };
	}
	function identity(req) {
		const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
		// Only an explicitly configured proxy may supply the viewer address. This never grants local access.
		const forwarded = req.get(options.clientIpHeader || 'cf-connecting-ip');
		const trusted = trustedProxy(req) && isIP(forwarded || '');
		const entry = read(sessionPath, {})[digest(token(req))];
		const browser = (local(req) || home(req)) ? people.localBrowser(homeBrowserToken(req)) : null;
		// Resolve an app credential here as well as in the later gate. `/api/people`
		// is mounted before that gate, so this is the only way its audit event can
		// carry the real device and the person linked to it.
		const device = (req.get('authorization') || req.get('x-jserver-app')) ? apps.resolve(req) : null;
		const person = browserIdentity(req) || (device?.personId ? { personId: device.personId, personName: device.personName } : null);
		// An app marker is trusted only after the normal authentication gate has
		// accepted either an approved app bearer or a session cookie. The app
		// declaration itself never authenticates anything.
		const signedIn = Boolean(req.jserverApp) || authenticated(req);
		const origins = [origin(req), publicOrigin].filter(Boolean);
		return { ip: trusted ? forwarded : peer, ipSource: trusted ? 'trusted proxy' : 'connection', local: local(req), client: clientOf(req, { authenticated: signedIn, origins }), appMarkers: appMarkers(req), browser: (req.get('user-agent') || 'Unknown browser').slice(0, 240), browserId: device?.id || person?.id || browser?.id || entry?.id || null, ...(browser ? {deviceName:browser.name} : {}), ...(device ? { deviceId: device.id, deviceName: device.name, appRole: device.role } : {}), home: home(req), ...(person ? { personId: person.personId, personName: person.personName } : {}) };
	}
	function homeBrowserToken(req) { return (req.headers.cookie || '').split(';').map(p => p.trim()).find(p => p.startsWith('tellybox_browser='))?.slice(17) || ''; }
	function browserIdentity(req) { return people.session(token(req)) || ((local(req) || home(req)) ? people.browserPerson(homeBrowserToken(req)) : null); }
	function log(type, req) { audit?.record(type, identity(req)); }
	function disconnect(key) {
		for (const response of responses.get(key) || []) response.destroy();
		responses.delete(key);
		options.onRevoke?.(key);
	}
	function revokeAll() {
		revokeEpoch++;
		people.revokeAll();
		save(sessionPath, {});
		for (const key of [...responses.keys()]) disconnect(key);
		options.onRevoke?.(null);
	}

	function read(file, fallback) {
		try { return JSON.parse(readFileSync(file, 'utf8')); }
		catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
	}
	function save(file, value) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const temporary = file + '.tmp';
		writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
		renameSync(temporary, file);
	}
	function local(req) {
		if (req.socket.localPort !== localPort || !localHosts.includes(req.hostname)) return false;
		// Never infer local access from forwarded addresses, even if a proxy is on this machine.
		if (Object.keys(req.headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('cf-'))) return false;
		const address = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
		return localAddresses.check(address, address.includes(':') ? 'ipv6' : 'ipv4');
	}
	function token(req) {
		return (req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1) || '';
	}
	function authenticated(req) {
		if (people.session(token(req))) return true;
		if (people.status().enabled) return false;
		const value = token(req);
		if (!/^[a-f0-9]{64}$/.test(value)) return false;
		const password = read(passwordPath, null);
		const session = read(sessionPath, {})[digest(value)];
		return Boolean(password && session && session.expires > Date.now() && session.version === password.version);
	}
	function secure(req) {
		return origin(req).startsWith('https://') || Boolean(publicOrigin.startsWith('https://') && req.get('host') === new URL(publicOrigin).host);
	}
	function setCookie(req, res, value, maxAge = lifetime) {
		res.cookie(cookieName, value, { httpOnly: true, sameSite: 'strict', secure: secure(req), path: '/', maxAge });
	}
	function csrf(req, res, next) {
		const expected = origin(req);
		if (!req.headers.origin || (req.headers.origin !== expected && req.headers.origin !== publicOrigin)) return res.status(403).json({ error: 'Open this page directly in jServer and try again.' });
		if (!req.is('application/json')) return res.status(415).json({ error: 'A JSON request is required.' });
		next();
	}
	function localOnly(req, res, next) {
		if (!local(req) || req.get('authorization') || req.get('x-jserver-app')) return res.status(403).json({ error: 'Open the local Tellybox address for this page.' });
		next();
	}
	// The read-only Activity view is for the installation owner, approved admin
	// apps, and the household at home. The local entry already shows it to any
	// home browser without a sign-in, so recognising the same household through
	// the trusted public entry must not give a different answer. Remote viewers
	// still need an administrator.
	function ownerSession(req) {
		const value = token(req);
		if (!/^[a-f0-9]{64}$/.test(value)) return false;
		const config = read(passwordPath, null);
		const session = read(sessionPath, {})[digest(value)];
		return Boolean(config && session && session.expires > Date.now() && session.version === config.version);
	}
	// One definition of "administrator" for pages and data routes alike. Browser
	// person sessions are viewers unless their account is linked to an approved
	// admin app; that link is the existing role model, so no second role store.
	// The configured installation owner is the one identity-based exception, so an
	// owner signing in by email cannot lock themselves out of their own server.
	function personAdminFor(personId) {
		if (!/^[a-f0-9]{32}$/.test(personId || '')) return false;
		if (people.isOwner(personId)) return true;
		return apps.devices().some(device => device.role === 'admin'
			&& people.device(device.id).personId === personId);
	}
	function ownerAdmin(req) {
		// An app credential is judged by its app role alone. A person session is
		// judged by the account's admin link, even when the request came from the
		// LAN. Only a request with no person identity at all falls back to the
		// local household-owner exemption.
		if (req.get('authorization') || req.get('x-jserver-app')) {
			return apps.resolve(req)?.role === 'admin';
		}
		const person = browserIdentity(req);
		if (person?.personId) return personAdminFor(person.personId);
		return local(req) || ownerSession(req);
	}
	function localOrHomePage(req, res, next) {
		if (!local(req) && !home(req)) return res.status(403).json({ error: 'Activity is available only at home or to an installation administrator.' });
		next();
	}
	app.use((req, res, next) => {
		res.setHeader('Cache-Control', 'no-store');
		req.jserverLocal = local(req);
		req.jserverOrigin = origin(req);
		next();
	});
	// People and app-access come first so the login bot can be handed a fully
	// assigned `apps` instance. The schema helpers read the bot through lazy
	// getters declared here, so the bot may be assigned after people without a
	// temporal-dead-zone hazard. It never starts unless a token is configured.
	let telegram;
	const people = createPeople(directory, { clock, audit, revoke: disconnect, ownerEmail: options.ownerEmail || '', ownerPersonId: options.ownerPersonId || '', ...(publicOrigin ? { loginUrl: publicOrigin + '/login' } : {}), ...(options.emailDelivery ? { deliver: options.emailDelivery } : {}),
		telegramEnabled: () => Boolean(telegram?.status().enabled),
		telegramBotUsername: () => telegram?.status().username || '',
		telegramSend: message => telegram?.sendMessage(message)
	});
	const apps = installAppAccess(app, { directory, people, browserPerson: browserIdentity, publicDirectory, local, home, identity, origin, publicOrigin, disconnect, audit, personAdmin: personAdminFor, notifyPending: record => telegram?.notifyPendingDevice(record) });
	telegram = createTelegramLogin({
		...(options.telegramTokenFile ? { tokenFile: options.telegramTokenFile } : {}),
		configFile: options.telegramConfigFile ?? path.join(directory, 'telegram-login.json'),
		watch: options.telegramWatch !== false,
		username: options.telegramBotUsername || '',
		fetch: options.telegramFetch,
		clock, audit,
		people: () => people,
		personAdmin: personId => personAdminFor(personId),
		deviceDecide: (code, decision, actor) => apps.decidePendingByCode(code, decision, actor),
		handleSignals: options.telegramHandleSignals !== false,
		log: options.telegramLog || console,
		...(options.telegramPollTimeout ? { pollTimeoutSeconds: options.telegramPollTimeout } : {})
	});
	if (options.telegramStart !== false) void telegram.start().catch(() => {});
	const loginProtection = createLoginProtection(directory);
	const deviceLink = createDeviceLink(directory, { apps, people, accountLimits: options.accountLimits, audit, clock: options.linkClock });
	// Account access is resolved from the signed-in person before any local/home
	// exemption. A household owner who never signed in is still full; a limited
	// or expired person is restricted even on a home/local browser. Admin apps
	// and people linked to an approved admin app keep the established bypass.
	const expiredEvictions = new Map();
	function accessForViewer(viewer) {
		const personId = viewer?.personId || (viewer?.deviceId ? people.device(viewer.deviceId).personId : '');
		return personId ? people.access(personId) : null;
	}
	function accountAdmin(req) {
		if (req?.jserverApp?.role === 'admin') return true;
		const person = browserIdentity(req);
		return Boolean(person?.personId && personAdminFor(person.personId));
	}
	function capabilitiesForViewer(viewer) {
		const access = accessForViewer(viewer);
		if (!access) return { ...allCapabilities };
		if (apps.personIsAdmin(access.personId)) return { ...allCapabilities };
		return access.capabilities;
	}
	function resolveCapabilities(viewer, req) {
		if (accountAdmin(req)) return { ...allCapabilities };
		return capabilitiesForViewer(viewer);
	}
	function viewerExpired(viewer) {
		const access = accessForViewer(viewer);
		if (!access?.expired) return false;
		return !apps.personIsAdmin(access.personId);
	}
	function evictExpired(access) {
		if (!access?.personId) return;
		if (expiredEvictions.get(access.personId) === access.expiry) return;
		expiredEvictions.set(access.personId, access.expiry);
		people.evictPerson(access.personId);
		apps.evictPerson(access.personId);
		options.onExpirePerson?.(access.personId);
	}
	// Belt and braces for a session that never makes another request: the tick
	// disconnects live responses and the activity tick stops playback within a
	// second. The request gate below is the immediate path.
	function sweepExpired() {
		let revoked = 0;
		for (const person of people.list().people) {
			if (!person.expired) { expiredEvictions.delete(person.id); continue; }
			if (apps.personIsAdmin(person.id)) continue;
			if (expiredEvictions.get(person.id) === person.expiry) continue;
			expiredEvictions.set(person.id, person.expiry);
			revoked += people.evictPerson(person.id);
			revoked += apps.evictPerson(person.id);
			options.onExpirePerson?.(person.id);
		}
		return revoked;
	}
	const expirySweep = setInterval(sweepExpired, 60000);
	expirySweep.unref?.();
	// The public player may contact the LAN for playback only, never for administration.
	app.use((req, res, next) => {
		const from = req.get('origin');
		if (!from || from === req.jserverOrigin) return next();
		const method = req.method === 'OPTIONS' ? req.get('access-control-request-method') : req.method;
		const allowed = (req.path === '/api/local-playback' && method === 'GET')
			|| (req.path === '/api/play' && method === 'POST')
			|| (/^\/api\/sessions\/[a-f0-9-]{36}(?:\/cast)?$/.test(req.path) && method === 'POST')
			|| (/^\/stream\/[a-f0-9-]{36}\/[A-Za-z0-9_-]+$/.test(req.path) && ['GET', 'HEAD'].includes(method));
		if (!req.jserverLocal || !publicOrigin || from !== publicOrigin || !allowed) return next();
		res.setHeader('Access-Control-Allow-Origin', publicOrigin);
		res.setHeader('Vary', 'Origin');
		res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
		res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
		res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
		if (req.get('access-control-request-private-network') === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
		if (req.method === 'OPTIONS') return res.sendStatus(204);
		next();
	});
	app.get('/api/local-playback', localOnly, (req, res) => res.json({ instance: options.instanceId }));
	app.get('/health', (req, res) => res.json({ ok: true }));
	if (options.serverHealth) {
		app.get('/api/auth/server-health', apps.requireAdmin, async (req, res) => {
			res.set('Cache-Control', 'no-store');
			res.json(await options.serverHealth());
		});
	}
	if (options.uploadLimit) {
		app.get('/api/auth/upload-limit', apps.requireAdmin, (req, res) => res.json(options.uploadLimit.status()));
		app.post('/api/auth/upload-limit', csrf, apps.requireAdmin, (req, res) => {
			const result = options.uploadLimit.set(req.body?.mbps,req.body?.schedule);
			audit?.record('upload_limit_changed', identity(req), { mbps: result.mbps });
			res.json(result);
		});
	}
	if (options.playbackDefaults) {
		app.get('/api/auth/playback-defaults', apps.requireAdmin, (req, res) => res.json(options.playbackDefaults.status()));
		app.post('/api/auth/playback-defaults', csrf, apps.writeCheck, apps.requireAdmin, (req, res) => {
			try {
				const result = options.playbackDefaults.set(req.body || {});
				audit?.record('playback_defaults_changed', identity(req), result);
				res.json(result);
			} catch (error) {
				res.status(error.status || 500).json({ error: error.status ? error.message : 'Playback defaults could not be saved.' });
			}
		});
	}
	if (options.pausedTimeout) {
		app.get('/api/auth/paused-timeout', apps.requireAdmin, (req, res) => res.json(options.pausedTimeout.status()));
		app.post('/api/auth/paused-timeout', csrf, apps.writeCheck, apps.requireAdmin, (req, res) => {
			try {
				const result = options.pausedTimeout.set(req.body || {});
				audit?.record('paused_timeout_changed', identity(req), result);
				res.json(result);
			} catch (error) {
				res.status(error.status || 500).json({ error: error.status ? error.message : 'Paused-stream timeout could not be saved.' });
			}
		});
	}
	app.get('/api/auth/status', (req, res) => {
		const atHome = home(req);
		// An approved app already holds a credential for this installation, so it may be
		// told the private origin to probe. A LAN device reached by hostname is often
		// neither `local` (the request arrived through the relay) nor `home` (the WAN
		// address does not match, especially with more than one connection), so without
		// this it could never discover the direct route. Browsers stay excluded: an HTTPS
		// page cannot use an http:// LAN origin anyway.
		const appDevice = (req.get('authorization') || req.get('x-jserver-app')) ? apps.resolve(req) : null;
		if ((req.jserverLocal || atHome) && !apps.present(req)) {
			const registered = people.registerBrowser(homeBrowserToken(req), req.get('user-agent'));
			if (registered && registered.token !== homeBrowserToken(req)) res.cookie('tellybox_browser',registered.token,{httpOnly:true,sameSite:'strict',secure:secure(req),path:'/',maxAge:365*86400000});
		}
		let scope = '';
		try { scope = typeof options.homeScope === 'function' ? String(options.homeScope(req) || '') : ''; } catch {}
		const installationInfo = (req.jserverLocal || atHome) ? installation(req) : null;
		const signedIn = browserIdentity(req);
		const account = signedIn?.personId ? people.access(signedIn.personId) : null;
		const admin = ownerAdmin(req);
		const fullAccess = accountAdmin(req);
		const telegramState = telegram.status();
		res.json({ email: people.status().enabled, local: req.jserverLocal, home: atHome, authenticated: authenticated(req), admin, configured: Boolean(read(passwordPath, null)),
			person: account?.personName || null,
			capabilities: fullAccess ? { ...allCapabilities } : account?.capabilities || { ...allCapabilities },
			expiry: account?.expiry ?? null,
			loginChannel: account?.loginChannel || 'email',
			telegram: telegramState.enabled,
			...(telegramState.enabled ? { telegramBot: telegramState.username || null, telegramReady: Boolean(telegramState.username) } : {}),
			expired: fullAccess ? false : account?.expired === true,
			...(scope ? { scope: scope.slice(0, 64) } : {}),
			...(installationInfo ? { installation: installationInfo } : {}),
			localPlayback: (req.jserverLocal || atHome || Boolean(appDevice)) && options.localPlaybackOrigin ? { origin: options.localPlaybackOrigin, instance: options.instanceId } : null });
	});
	app.get('/api/auth/email/status', (req, res) => res.json({ enabled: people.status().enabled }));
	app.post('/api/auth/email/code', csrf, async (req, res) => {
		const caller = identity(req);
		try {
			if (!caller.local && !caller.home) loginProtection.attempt(caller.ip, req.body?.email);
			res.json(await people.requestEmail(req.body?.email, caller.ip, caller));
		} catch (error) { recordLoginFailure(req, caller, error, 'request-code', 'email'); throw error; }
	});
	// Telegram sign-in is a separate channel with the same challenge store. The
	// response is deliberately identical for a linked, unlinked or unknown
	// username, so this route cannot be used to enumerate accounts.
	app.post('/api/auth/telegram/code', csrf, async (req, res) => {
		const caller = identity(req);
		try {
			if (!caller.local && !caller.home) loginProtection.attempt(caller.ip, '');
			res.json(await people.requestTelegram(req.body?.telegramUsername ?? req.body?.identifier, caller.ip, caller));
		} catch (error) { recordLoginFailure(req, caller, error, 'request-code', 'telegram'); throw error; }
	});
	app.post('/api/auth/email/verify', csrf, async (req, res) => {
		const caller = identity(req);
		const started = Date.now();
		const settle = async () => {
			const remaining = verifyLatencyFloor - (Date.now() - started);
			if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
		};
		try {
			if (!caller.local && !caller.home) loginProtection.check(caller.ip);
			const result = people.verify(req.body || {}, caller);
			await settle();
			setCookie(req, res, result.token, result.expires - Date.now());
			res.json({ status: result.status, name: result.name });
		} catch (error) {
			recordLoginFailure(req, caller, error, 'verify-code', 'sign-in');
			await settle();
			throw error;
		}
	});
	function recordLoginFailure(req, caller, error, step, method) {
		const email = step === 'request-code' && method === 'email' && typeof req.body?.email === 'string' && req.body.email.length <= 254 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(req.body.email.trim()) ? req.body.email.trim().toLowerCase() : '';
		const telegramUsername = method === 'telegram' && typeof req.body?.telegramUsername === 'string' && req.body.telegramUsername.length <= 64 ? req.body.telegramUsername.trim().replace(/^@/, '').slice(0, 32) : '';
		const signInChannel = error.channel || method;
		const reason = error.code === 'LOGIN_IP_BLOCKED' ? 'IP blocked for 24 hours' : error.code === 'ACCOUNT_EXPIRED' ? 'Account expired' : error.status === 429 ? 'Sign-in rate limit reached' : error.status === 401 ? (signInChannel === 'telegram' ? 'Incorrect or expired Telegram code' : signInChannel === 'email' ? 'Incorrect or expired email code' : 'Incorrect or expired sign-in code') : error.status === 403 ? 'Access not approved or blocked' : error.status === 400 ? 'Invalid sign-in details' : error.status === 503 ? 'Sign-in temporarily unavailable' : 'Sign-in temporarily unavailable';
		audit?.record(error.status === 429 ? 'login_throttled' : 'login_failed', caller, { method, step, email, ...(telegramUsername ? { telegramUsername } : {}), ...(error.channel ? { channel: error.channel } : {}), reason });
	}
	app.get('/api/auth/email/me', (req, res) => {
		const person = people.session(token(req), false);
		res.json(person ? { status: person.status, name: person.personName } : { status: 'signed-out' });
	});
	app.get('/api/people', apps.requireAdmin, (req, res) => res.json({ ...people.list(), apps: apps.devices(), telegram: telegram.status() }));
	app.get('/api/auth/login-protection', apps.requireAdmin, (req, res) => {
		res.set('Cache-Control', 'no-store');
		const connections = loginProtection.snapshot();
		const failed = (audit?.snapshot().recent || []).filter(e => ['login_failed','login_throttled','login_limit_reset'].includes(e.type)).slice(0,100)
			.map(e => ({ id: e.id, time: e.time, type: e.type, ip: e.targetIp || e.ip, email: e.email || '', local: e.type !== 'login_limit_reset' && Boolean(e.home || e.local),
				reason: e.reason || (e.type === 'login_throttled' ? 'Sign-in rate limit reached' : 'Incorrect password'), method: e.method || 'password' }));
		res.json({ blocked: connections.filter(e => e.state === 'blocked'), connections, failed, historyLimit: 100, retentionDays: 30 });
	});
	app.post('/api/auth/login-protection', apps.writeCheck, apps.requireAdmin, (req, res) => {
		const entry = loginProtection.snapshot().find(e => e.id === req.body?.id);
		const result = loginProtection.unblock(req.body?.id);
		if (entry) audit?.record('login_limit_reset', identity(req), { targetIp: entry.ip, email: entry.email, method: 'admin', reason: entry.state === 'blocked' ? 'IP block cleared by administrator' : 'Email submission counter reset by administrator' });
		res.json(result);
	});
	if(options.remoteControls){
		app.get('/api/remote-controls',apps.requireAdmin,(req,res)=>res.set('Cache-Control','no-store').json(options.remoteControls.status()));
		app.post('/api/remote-controls',apps.writeCheck,apps.requireAdmin,(req,res)=>{
			const result=options.remoteControls.set(req.body);
			audit?.record('remote_controls_changed',identity(req),result);
			res.json(result);
		});
	}
	if(options.accountLimits){
		const known=id=>people.list().people.some(p=>'person:'+p.id===id)||apps.devices().some(d=>'device:'+d.id===id);
		app.get('/api/account-limits/:id',apps.requireAdmin,(req,res)=>{if(!known(req.params.id))return res.sendStatus(404);res.json(options.accountLimits.status(req.params.id));});
		app.post('/api/account-limits/:id',apps.writeCheck,apps.requireAdmin,(req,res)=>{if(!known(req.params.id))return res.sendStatus(404);res.json(options.accountLimits.set(req.params.id,req.body||{}));});
	}
	// Q70 device link codes. The device asks unauthenticated (same transport rules
	// as enrolment: local or the secure public address); the claim needs an
	// approved account session, or an administrator choosing the account. Nothing
	// here approves a device until an account holder claims the code, so the
	// normal playback gate keeps refusing unclaimed devices.
	app.post('/api/link/start', (req, res) => {
		if (!req.is('application/json')) return res.sendStatus(415);
		if (!local(req) && !origin(req).startsWith('https://')) return res.status(403).json({ error: 'Use the secure jServer address.' });
		if (req.get('origin') && req.get('origin') !== origin(req) && req.get('origin') !== publicOrigin) return res.sendStatus(403);
		const caller = identity(req);
		try {
			res.json(deviceLink.start({ deviceId: req.body?.deviceId, platform: platformOf(req) || req.body?.platform, name: req.body?.name }, caller));
		} catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'The link code could not be created.' }); }
	});
	app.get('/api/link/status', (req, res) => {
		// Same transport rule as start: the pickup response can carry the device
		// credential, so never serve it over plain HTTP.
		if (!local(req) && !origin(req).startsWith('https://')) return res.status(403).json({ error: 'Use the secure jServer address.' });
		try { res.json(deviceLink.status(String(req.query.deviceId || ''), identity(req).ip)); }
		catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'The link status could not be read.' }); }
	});
	app.post('/api/people/link-code', apps.writeCheck, (req, res) => {
		const session = people.session(token(req));
		let personId = session?.personId || '';
		if (!personId) {
			if (!ownerAdmin(req)) return res.status(403).json({ error: 'Sign in with your email account to link a device.' });
			personId = String(req.body?.personId || '');
			if (!/^[a-f0-9]{32}$/.test(personId)) return res.status(400).json({ error: 'Choose an account to link this device to.' });
		}
		try { res.json(deviceLink.claim({ code: req.body?.code, personId }, identity(req))); }
		catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'The device could not be linked.' }); }
	});
	// The signed-in account holder's own devices and allowances. Never another
	// account's data; local/home browsers without an email account get nothing.
	app.get('/api/people/me', (req, res) => {
		const session = people.session(token(req));
		const person = session?.personId && people.list().people.find(p => p.id === session.personId);
		if (!person || person.status !== 'approved') return res.status(403).json({ error: 'Sign in with your email account to see your devices.' });
		const devices = apps.forPerson(person.id);
		const linkedIds = new Set(devices.map(device => device.id));
		const watchingNow = (audit?.snapshot().active || []).filter(entry => entry.purpose !== 'download' && !entry.local && !entry.home
			&& (entry.personId === person.id || linkedIds.has(entry.deviceId))).length;
		res.json({ person: { id: person.id, name: person.name, email: person.email }, devices, allowances: deviceLink.allowances(person.id),
			limits: options.accountLimits ? options.accountLimits.status('person:' + person.id) : null, watchingNow });
	});
	// Self-service removal: unlink a device this account owns so a slot frees up.
	// The device keeps its separate approval; an administrator can still revoke it.
	app.post('/api/people/me/devices', apps.writeCheck, (req, res) => {
		const session = people.session(token(req));
		if (!session?.personId) return res.status(403).json({ error: 'Sign in with your email account to manage your devices.' });
		const deviceId = String(req.body?.deviceId || '');
		if (req.body?.action !== 'remove' || !/^[a-f0-9]{32}$/.test(deviceId)) return res.status(400).json({ error: 'Choose a device to remove.' });
		if (people.device(deviceId).personId !== session.personId) return res.sendStatus(404);
		people.manage({ action: 'unlink', deviceId, method: 'self-service' }, identity(req));
		res.json({ ok: true, allowances: deviceLink.allowances(session.personId) });
	});
	app.post('/api/people/browsers', apps.writeCheck, apps.requireAdmin, (req,res) => res.json(people.manageBrowser(req.body || {})));
	// Telegram linking is the one account action an approved account holder may
	// perform for themselves. Everything else on `/api/people` stays admin-only.
	app.post('/api/people', apps.writeCheck, (req, res, next) => {
		const action = req.body?.action;
		if (action !== 'telegram-link' && action !== 'telegram-unlink') return next();
		const personId = String(req.body?.id || '');
		if (!/^[a-f0-9]{32}$/.test(personId)) return res.status(400).json({ error: 'Choose an account.' });
		const callerPerson = people.session(token(req))?.personId || '';
		if (!ownerAdmin(req) && callerPerson !== personId) return res.status(403).json({ error: 'You can only change Telegram for your own account.' });
		try {
			const result = people.manage({ action, id: personId }, identity(req));
			res.json(result);
		} catch (error) {
			res.status(error.status || 500).json({ error: error.status ? error.message : 'Telegram could not be updated.' });
		}
	});
	app.post('/api/people', apps.writeCheck, apps.requireAdmin, async (req, res) => {
		if (['device', 'unlink'].includes(req.body?.action) && !apps.devices().some(d => d.id === req.body.deviceId)) return res.sendStatus(404);
		// The manual admin link obeys the same platform allowance as a code claim.
		if (req.body?.action === 'device') {
			const device = apps.devices().find(d => d.id === req.body.deviceId);
			try { deviceLink.checkAllowance(req.body.id, device?.platform, device?.id); }
			catch (error) { return res.status(error.status || 500).json({ error: error.status ? error.message : 'The device could not be linked.' }); }
		}
		const result = await people.manage(req.body || {}, identity(req));
		// `access` and `preset` can make an account expire just as `expiry` can.
		// Sweep before responding so a past date evicts the session immediately.
		if (['expiry', 'access', 'preset'].includes(req.body?.action)) sweepExpired();
		res.json(result);
	});
	app.get('/api/auth/email/config', apps.requireAdmin, (req, res) => res.json(people.status()));
	app.post('/api/auth/email/config', apps.writeCheck, apps.requireAdmin, (req, res) => res.json(people.configure(req.body || {})));
	app.get('/login', (req, res) => {
		if (req.jserverLocal || authenticated(req) || home(req)) return res.redirect('/');
		res.set('Cache-Control', pageCacheControl(req.path) || 'no-cache');
		res.sendFile(path.join(publicDirectory, 'login.html'));
	});
	app.get(['/settings', '/settings.html'], localOnly, (req, res) => {
		res.set('Cache-Control', pageCacheControl(req.path) || 'no-cache');
		res.sendFile(path.join(publicDirectory, 'settings.html'));
	});
	app.get('/api/auth/tunnel', apps.requireAdmin, async (req, res) => res.json(options.tunnelStatus ? await options.tunnelStatus() : { url: null, connected: false }));
	app.get(['/activity', '/activity.html'], (req, res, next) => {
		// The local entry already shows Activity to any home browser without a
		// sign-in. The trusted public entry recognises the same household, so it
		// must give the same answer; remote viewers still need an administrator.
		if (!ownerAdmin(req) && !home(req)) return res.status(403).json({ error: 'Activity is available to installation administrators only.' });
		res.set('Cache-Control', pageCacheControl(req.path) || 'no-cache');
		res.sendFile(path.join(publicDirectory, 'activity.html'));
	});
	// The full log uses the same audience as the Activity page: the household
	// at home, or an installation administrator. `apps.requireAdmin` alone
	// rejected a remote owner-password session even though ownerAdmin accepts
	// it for the page and the summary, which left the button working but the
	// log API returning 403.
	const activityReader = (req, res, next) => {
		// A request that carries app credentials is judged by the app role alone,
		// exactly as before: a viewer token on the LAN must not inherit owner
		// access just because the socket is local.
		if (req.get('authorization') || req.get('x-jserver-app')) return apps.requireAdmin(req, res, next);
		if (ownerAdmin(req) || home(req)) return next();
		return res.status(403).json({ error: 'Activity is available to installation administrators only.' });
	};
	app.get('/api/activity', activityReader, (req, res) => {
		res.set('Cache-Control', 'no-store');
		const config = read(passwordPath, null);
		const peopleState = people.list();
		const names = new Map((peopleState.people || []).map(person => [person.id, person.name]));
		const sessions = Object.values(read(sessionPath, {})).filter(entry => entry.expires > Date.now() && entry.version === config?.version)
			.map(({ id, ip, browser, created, expires, personId }) => ({ id, ip, browser, created, expires, personId, personName: names.get(personId) || '' }));
		const emailBrowsers = (peopleState.browsers || []).map(browser => ({ ...browser, personName: names.get(browser.personId) || '' }));
		const localBrowsers = (peopleState.localBrowsers || []).map(browser => ({ ...browser, localBrowser: true,
			personName: names.get(browser.personId) || browser.name || '' }));
		const query = req.query || {};
		// Only the one supported grouping is forwarded; anything else keeps the
		// default one-row-per-record response.
		const group = query.group === 'sessions' ? 'sessions' : '';
		res.json({ ...audit?.snapshot({
			recentLimit: Number(query.limit) || 100, recentOffset: Number(query.offset) || 0,
			type: String(query.type || 'all'), q: String(query.q || ''), user: String(query.user || ''),
			device: String(query.device || ''), date: String(query.date || ''), group
		}), browsers: [...sessions, ...emailBrowsers, ...localBrowsers] });
	});
	for (const file of ['style.css', 'auth.js', 'connection-status.js', 'icon.svg', 'tellybox-logo.png', 'tellybox-wordmark.png', 'tellybox-mark.svg', 'tmdb-logo.svg', 'asset-fallback.js']) app.get('/' + file, (req, res) => {
		// Signed-out shell assets: these must be fetchable before the gate, so
		// they may stay publicly cacheable. Versioned files can be pinned; the
		// rest revalidate with their ETag instead of the auth-wide no-store.
		res.setHeader('Cache-Control', staticCacheControl(req.path, req.url, { publiclyCacheable: true }) || 'max-age=0, must-revalidate');
		res.sendFile(path.join(publicDirectory, file));
	});

	app.post('/api/auth/password', csrf, apps.requireAdmin, async (req, res) => {
		const password = req.body?.password;
		if (typeof password !== 'string' || password.length < 12 || password.length > 200) return res.status(400).json({ error: 'Use a password between 12 and 200 characters.' });
		if (changing) return res.status(429).json({ error: 'A password change is already in progress.' });
		changing = true;
		try {
			const salt = randomBytes(32).toString('hex');
			const hash = await deriveKey(password, salt, 64);
			save(passwordPath, { salt, hash: hash.toString('hex'), version: randomBytes(16).toString('hex') });
			revokeAll();
			log('password_changed', req);
			attempts.clear();
			setCookie(req, res, '', 0);
			res.json({ ok: true });
		} finally { changing = false; }
	});
	app.post('/api/auth/revoke', csrf, apps.requireAdmin, (req, res) => {
		revokeAll();
		log('sessions_revoked', req);
		setCookie(req, res, '', 0);
		res.json({ ok: true });
	});
	app.post('/api/auth/revoke-browser', csrf, apps.requireAdmin, (req, res) => {
		const sessions = read(sessionPath, {});
		const key = Object.keys(sessions).find(key => sessions[key].id === req.body?.id);
		if (!key) { people.revokeBrowser(req.body?.id); return res.json({ ok: true }); }
		delete sessions[key];
		save(sessionPath, sessions);
		disconnect(key);
		log('browser_revoked', req);
		res.json({ ok: true });
	});
	app.post('/api/auth/login', csrf, async (req, res) => {
		if (people.status().enabled) return res.status(403).json({ error: 'Please use email sign-in.' });
		const address = identity(req).ip;
		const now = Date.now();
		const epoch = revokeEpoch;
		for (const [ip, value] of attempts) if (value.until <= now) attempts.delete(ip);
		let attempt = attempts.get(address);
		if (attempt?.count >= 8 || busy >= 2 || attempts.size >= 1000) {
			log('login_throttled', req);
			res.setHeader('Retry-After', String(Math.max(1, Math.ceil(((attempt?.until || now + 30000) - now) / 1000))));
			return res.status(429).json({ error: 'Too many attempts. Please wait before trying again.' });
		}
		if (!attempt) { attempt = { count: 0, until: now + 15 * 60000 }; attempts.set(address, attempt); }
		attempt.count++;
		const config = read(passwordPath, null);
		if (!config) return res.status(503).json({ error: 'Remote access is waiting for the owner to set a password at home.' });
		const password = req.body?.password;
		if (typeof password !== 'string' || password.length > 200) { log('login_failed', req); return res.status(401).json({ error: 'That password is not correct.' }); }
		busy++;
		try {
			const hash = await deriveKey(password, config.salt, 64);
			if (!timingSafeEqual(hash, Buffer.from(config.hash, 'hex'))) { log('login_failed', req); return res.status(401).json({ error: 'That password is not correct.' }); }
			// A simultaneous password change must not grant access with the old password.
			if (read(passwordPath, null)?.version !== config.version || epoch !== revokeEpoch) return res.status(401).json({ error: 'Access settings changed. Please try again.' });
			attempts.delete(address);
			const sessions = Object.fromEntries(Object.entries(read(sessionPath, {})).filter(([, entry]) => entry.expires > now && entry.version === config.version));
			const value = randomBytes(32).toString('hex');
			const keys = Object.keys(sessions);
			if (keys.length >= 256) { disconnect(keys[0]); delete sessions[keys[0]]; }
			const viewer = identity(req);
			const browserId = randomBytes(16).toString('hex');
			sessions[digest(value)] = { expires: now + lifetime, version: config.version, id: browserId, ip: viewer.ip, browser: viewer.browser, created: now };
			save(sessionPath, sessions);
			audit?.record('login_success', { ...viewer, browserId });
			setCookie(req, res, value);
			res.json({ ok: true });
		} finally { busy--; }
	});
	app.post('/api/auth/logout', csrf, (req, res) => {
		log('logout', req);
		people.end(token(req));
		const sessions = read(sessionPath, {});
		const key = digest(token(req));
		delete sessions[key];
		save(sessionPath, sessions);
		disconnect(key);
		setCookie(req, res, '', 0);
		res.json({ ok: true });
	});

	// Gate every remaining route, including images, HLS playlists, segments and direct streams.
	app.use((req, res, next) => {
		if (apps.present(req)) {
			const device = apps.resolve(req);
			if (!device) return res.status(401).json({ error: 'This app is awaiting approval, expired or revoked.' });
			req.jserverApp = device;
			req.jserverViewer = { ...identity(req), browserId: device.id, deviceId: device.id, deviceName: device.name, ...people.device(device.id) };
			req.jserverOwner = device.owner;
			if (req.path.startsWith('/stream/') || req.path.startsWith('/api/downloads/') || req.path.startsWith('/api/episode-downloads/')) {
				if (!responses.has(device.owner)) responses.set(device.owner, new Set());
				responses.get(device.owner).add(res);
				res.on('close', () => { responses.get(device.owner)?.delete(res); if (!responses.get(device.owner)?.size) responses.delete(device.owner); });
			}
			return next();
		}
		const signedIn = authenticated(req);
		if (req.jserverLocal || signedIn || home(req)) {
			req.jserverViewer = identity(req);
			req.jserverOwner = req.jserverLocal ? 'local' : signedIn ? (people.session(token(req))?.owner || digest(token(req))) : `home:${req.jserverViewer.ip}`;
			if (!req.jserverLocal && (req.path.startsWith('/stream/') || req.path.startsWith('/api/episode-downloads/'))) {
				const key = req.jserverOwner;
				if (!responses.has(key)) responses.set(key, new Set());
				responses.get(key).add(res);
				res.on('close', () => { responses.get(key)?.delete(res); if (!responses.get(key)?.size) responses.delete(key); });
			}
			return next();
		}
		if (['/', '/index.html', '/discover', '/discover.html', '/search', '/search.html', '/coming-soon', '/coming-soon.html'].includes(req.path)) return res.redirect('/login');
		res.status(401).json({ error: 'Please sign in to jServer.' });
	});
	// Expiry is checked on every authenticated request, not only at sign-in, so
	// an already-open browser, TV or stream cannot keep watching. The auth status
	// and capability payloads stay readable so the client can show "Expired"
	// instead of a generic failure.
	const expiryExempt = /^\/api\/(?:auth\/(?:status|logout|email(?:\/|$))|apps\/me|capabilities)$/;
	app.use((req, res, next) => {
		if (expiryExempt.test(req.path) || !req.jserverViewer || accountAdmin(req)) return next();
		const access = accessForViewer(req.jserverViewer);
		if (!access?.expired) return next();
		evictExpired(access);
		res.status(403).json({ error: 'This account has expired.', code: 'ACCOUNT_EXPIRED' });
	});
	// Evaluate on every request: a client hint or a previously granted role is not authority.
	const canShare = req => Boolean(req.jserverApp?.role === 'admin' || local(req) || home(req));
	app.get('/api/capabilities', (req, res) => {
		res.setHeader('Cache-Control', 'no-store');
		const playbackDefaults = options.playbackDefaults?.status() || { englishSubtitles:false, autoNext:false, skipIntros:false };
		const access = accessForViewer(req.jserverViewer);
		const capabilities = accountAdmin(req) ? { ...allCapabilities } : access?.capabilities || { ...allCapabilities };
		// Reported live rather than at boot: when the WAN is down the app hides the
		// sections that cannot work instead of offering buttons that fail.
		const upstream = options.upstreamStatus?.();
		res.json({ ...options.installationCapabilities, playbackDefaults, canShare:canShare(req),canDownload:(options.remoteControls?.allowed(req.jserverViewer)??true)&&(options.accountLimits?.allowed(req.jserverViewer,true)??true), access: capabilities, capabilities, expiry: access?.expiry ?? null, loginChannel: access?.loginChannel || 'email', expired: access?.expired === true, ...(upstream ? { upstream } : {}) });
	});
	app.use('/api/shares', (req, res, next) => {
		if (!canShare(req)) return res.status(403).json({ error: 'Sharing is available to administrators or at home.' });
		next();
	});
	return { resolveApp: apps.resolve, telegram, viewerAccount: viewer => viewer?.deviceId ? {...viewer,personId:undefined,personName:undefined,...people.device(viewer.deviceId)} : viewer, identity, resolveCapabilities, capabilitiesForViewer, viewerExpired, sweepExpired, isLocal: local, isHome: req => local(req) || home(req), isOwnerAdmin: ownerAdmin, revokeOwner: disconnect, validOwner: key => key === 'local' || (key.startsWith('email:') ? people.validOwner(key) : key.startsWith('share:') ? Boolean(options.validShareOwner?.(key)) : key.startsWith('app:') ? apps.validOwner(key) : key.startsWith('home:') ? Boolean(options.homeNetwork?.matches(key.slice(5))) : (() => {
		const config = read(passwordPath, null);
		const session = read(sessionPath, {})[key];
		return Boolean(config && session && session.expires > Date.now() && session.version === config.version);
	})()) };
}
