import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { atomicJson, configStore, redacted, validateConfig, telegramTokenPattern } from './config.mjs';
import { services, infrastructure, presets } from './services.mjs';
import { relayManager } from './relay-jobs.mjs';
import { loadOrCreateMainKeys } from '../relay-media/keys.mjs';
import { createWorkerRegistry } from '../relay-media/registry.mjs';
import { workerDeployment, relayMediaCaddyBlock, scopedCaddyScript, mainWorkerControlScript, workerActivationScript } from './relay-worker.mjs';
import { setupHosts, localConnectionSuggestion } from './setup-hosts.mjs';
import { relayHealth } from './relay-health.mjs';
import { installReleaseVersion } from '../release-version.mjs';
import { createHomeAssistantTokens } from '../home-assistant.mjs';
import { createRefreshAlertTokens } from '../refresh-alert.mjs';
import { createDispatcharrStatus } from './dispatcharr-status.mjs';
import { createDispatcharrStreams, createCachedCatalogue, createCachedLocalSessions } from './dispatcharr-streams.mjs';
import { createQbittorrentSettings } from './qbittorrent-settings.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
/** Drop entries whose expiry (a timestamp, or a bucket's `until`) has passed. */
export function pruneExpired(store, now) {
	let removed = 0;
	for (const [key, value] of store) {
		const expiry = typeof value === 'number' ? value : value?.until;
		if (!(expiry > now)) { store.delete(key); removed++; }
	}
	return removed;
}
export function createSetup({ directory, apply = async () => {}, status = () => ({}), fetcher = fetch, clock = Date.now, allowedHosts = '', streams = null }) {
	const hostAllowed=setupHosts(allowedHosts);
	const app = express(), store = configStore(directory), sessions = new Map(), attempts = new Map(), relay = relayManager(directory);
	// Expired login buckets used to survive until that same address signed in again,
	// so one entry per source address was kept forever. Sweep them on the same clock
	// as sessions, at most once a minute, and always after a successful sign-in.
	const sweep = now => { pruneExpired(sessions, now); pruneExpired(attempts, now); };
	let sweptAt = 0;
	const dispatcharrStatus = createDispatcharrStatus({ store, directory, fetcher, clock });
	// The media process writes activity to <HOMELAB_DATA>/access/activity.json,
	// the same file the Activity page reads. The setup process only reads it,
	// with a small cache, to attribute a stream to a local viewer.
	const dispatcharrStreams = streams || createDispatcharrStreams({ store, fetcher, clock,
		catalogue: createCachedCatalogue({ directory, clock }),
		sessions: createCachedLocalSessions({ directory: path.join(directory, 'access'), clock }) });
	const qbittorrent = createQbittorrentSettings({ directory, fetcher });
	const sessionValid = token => Boolean(token) && (sessions.get(hash(token)) || 0) > clock();
	let relayKeys = null, relayWorkers = null;
	const relayState = () => {
		if (!relayKeys) { relayKeys = loadOrCreateMainKeys(directory); relayWorkers = createWorkerRegistry(directory, { mainControlKey: relayKeys.control }); }
		return { keys: relayKeys, workers: relayWorkers };
	};
	const relayKeyExists = () => existsSync(path.join(directory, 'relay', 'main-control-key.json'));
	function assertRelayReady() {
		if (!relayKeyExists()) throw Object.assign(Error('Relay media needs an approved relay worker. Create an enrolment and approve the worker first.'), { status: 409 });
		const state = relayState().workers.status(), worker = state.worker;
		if (!state.approved || !worker || worker.state !== 'approved') throw Object.assign(Error('Relay media needs an approved relay worker. Create an enrolment and approve the worker first.'), { status: 409 });
		if (!worker.selfTest?.ok) throw Object.assign(Error('The relay worker has not passed its self-test. Run the worker check again.'), { status: 409 });
		if (!worker.lastSeen || clock() - worker.lastSeen > 15000) throw Object.assign(Error('The relay worker has not reported for 15 seconds. Start it and refresh before applying On relay.'), { status: 409 });
	}
	const remoteHealth = relayHealth(directory, { fetcher, clock, localPort: Number(process.env.PORT || 8082) });
	// The media process receives this same directory as AUTH_DIR.
	const homeAssistant = createHomeAssistantTokens(path.join(directory, 'access'));
	// A second, write-only ingest credential. Its file and scope are separate
	// from the Home Assistant read-only token, so neither can stand in for the
	// other. Only this owner-authenticated setup surface can issue it.
	const refreshAlert = createRefreshAlertTokens(path.join(directory, 'access'));
	const ownerFile = path.join(directory, 'owner.json'), bootstrapFile = path.join(directory, 'bootstrap.json');
	let owner = existsSync(ownerFile) ? JSON.parse(readFileSync(ownerFile, 'utf8')) : null;
	if (!owner && !existsSync(bootstrapFile)) atomicJson(bootstrapFile, { token: randomBytes(24).toString('hex') });
	const bootstrap = !owner ? JSON.parse(readFileSync(bootstrapFile, 'utf8')).token : '';
	app.disable('x-powered-by');
	app.use((req, res, next) => {
		// A private bind may be enabled explicitly. Locality never bypasses owner authentication.
		if (!hostAllowed(req.get('host')) || Object.keys(req.headers).some(name=>name==='forwarded'||name.startsWith('x-forwarded-')||name.startsWith('cf-'))) return res.sendStatus(403);
		res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
			'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
		if (!['GET', 'HEAD'].includes(req.method) && (req.get('origin') !== `http://${req.get('host')}` || !req.is('application/json'))) return res.sendStatus(403);
		next();
	});
	app.use(express.json({ limit: '48kb' }));
	installReleaseVersion(app);
	app.get('/server-version.js', (req, res) => res.sendFile(fileURLToPath(new URL('../public/server-version.js', import.meta.url))));
	app.get('/api/setup/status', (req, res) => res.json({ claimed: Boolean(owner) }));
	app.post('/api/setup/login', (req, res) => {
		const ip = req.socket.remoteAddress, now = clock();
		if (now - sweptAt > 60000) { sweep(now); sweptAt = now; }
		const old = attempts.get(ip);
		const bucket = old && old.until > now ? old : { count: 0, until: now + 900000 };
		attempts.set(ip, bucket);
		if (++bucket.count > 8) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
		const password = req.body?.password;
		if (typeof password !== 'string' || password.length < 12 || password.length > 200) return res.status(400).json({ error: 'Use a password of 12–200 characters.' });
		if (!owner) {
			if (!equal(req.body.bootstrap, bootstrap)) return res.status(401).json({ error: 'Check the setup code.' });
			const salt = randomBytes(32).toString('hex');
			owner = { salt, password: scryptSync(password, salt, 64).toString('hex') };
			atomicJson(ownerFile, owner);
			atomicJson(bootstrapFile, { consumed: true });
		} else if (!equal(scryptSync(password, owner.salt, 64).toString('hex'), owner.password)) return res.status(401).json({ error: 'Check your password.' });
		attempts.delete(ip);
		sweep(now);
		if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
		const token = randomBytes(32).toString('hex'); sessions.set(hash(token), now + 3600000);
		res.cookie('tellybox_setup', token, { httpOnly: true, sameSite: 'strict', path: '/', maxAge: 3600000 });
		res.json({ ok: true });
	});
	// The media service asks its own loopback setup endpoint for the sanitized
	// stream report after the main-site local/home/admin guard has allowed the
	// caller. This route never accepts configuration, credentials or a target,
	// and it refuses anything that did not arrive over the loopback interface.
	app.get('/api/setup/dispatcharr/streams/readonly', async (req, res) => {
		const address = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
		res.set('Cache-Control', 'no-store');
		if (!['127.0.0.1', '::1'].includes(address)) {
			return res.status(403).json({ error: 'Read-only stream monitoring is available only to the local media service.' });
		}
		try {
			res.json(await dispatcharrStreams.get({ refresh: req.query?.refresh === '1' }));
		} catch {
			res.status(503).json({ error: 'Dispatcharr streams could not be checked.' });
		}
	});
	app.use('/api/setup', (req, res, next) => {
		const token = req.get('cookie')?.match(/(?:^|;\s*)tellybox_setup=([a-f0-9]{64})(?:;|$)/)?.[1];
		if (!token || (sessions.get(hash(token)) || 0) <= clock()) return res.status(401).json({ error: 'Sign in to configure this installation.' });
		next();
	});
	// Session probe for the main app. It returns no identity, configuration or
	// token material, only that the existing owner session is still valid.
	app.get('/api/setup/session', (req, res) => {
		res.set('Cache-Control', 'no-store');
		res.json({ ok: true });
	});
	app.get('/api/setup/config', (req, res) => res.json({ config: redacted(store.get()), services, infrastructure, presets, runtime: status(), connection:localConnectionSuggestion(req.socket.remoteAddress) }));
	app.get('/api/setup/dispatcharr/status', async (req, res) => {
		// Placement after the /api/setup session guard means no cache entry is
		// read and no upstream request is made before the administrator check.
		res.set('Cache-Control', 'no-store');
		try { res.json(await dispatcharrStatus.get({ refresh: req.query?.refresh === '1' })); }
		catch { res.status(500).json({ error: 'Dispatcharr status could not be checked.' }); }
	});
	app.get('/api/setup/dispatcharr/streams', async (req, res) => {
		// Same owner-session guard as every /api/setup route. The session is
		// captured so it can be re-checked after the upstream await: a session
		// revoked mid-request must not receive the result.
		const token = req.get('cookie')?.match(/(?:^|;\s*)tellybox_setup=([a-f0-9]{64})(?:;|$)/)?.[1] || '';
		res.set('Cache-Control', 'no-store');
		try {
			const value = await dispatcharrStreams.get({ refresh: req.query?.refresh === '1' });
			if (!sessionValid(token)) return res.status(401).json({ error: 'Sign in to configure this installation.' });
			res.json(value);
		} catch {
			res.status(503).json({ error: 'Dispatcharr streams could not be checked.' });
		}
	});
	app.post('/api/setup/config', (req, res) => {
		const next = validateConfig(req.body, store.get());
		if (next.services.dispatcharr?.enabled && next.services.dispatcharr.location === 'relay') assertRelayReady();
		res.json({ config: store.save(req.body), saved: true, applyRequired: true });
	});
	// qBittorrent writes the same `qbittorrent.json` inside AUTH_DIR that the
	// media process reads. Every route below is behind the owner-session guard
	// above. Only the password is withheld and no response echoes a target.
	const qbittorrentError = (res, error) => res.status(error?.status || 400).json({
		error: error?.status ? error.message : 'The qBittorrent settings could not be saved.'
	});
	app.get('/api/setup/qbittorrent', (req, res) => {
		res.set('Cache-Control', 'no-store');
		res.json(qbittorrent.status());
	});
	app.post('/api/setup/qbittorrent', (req, res) => {
		res.set('Cache-Control', 'no-store');
		try { res.json({ ...qbittorrent.save(req.body), saved: true }); }
		catch (error) { qbittorrentError(res, error); }
	});
	app.post('/api/setup/qbittorrent/test', async (req, res) => {
		res.set('Cache-Control', 'no-store');
		try { res.json(await qbittorrent.test(req.body)); }
		catch (error) { qbittorrentError(res, error); }
	});
	app.post('/api/setup/qbittorrent/disconnect', (req, res) => {
		res.set('Cache-Control', 'no-store');
		res.json({ ...qbittorrent.remove(), removed: true });
	});
	app.get('/api/setup/home-assistant', (req, res) => res.json(homeAssistant.status()));
	app.post('/api/setup/home-assistant', (req, res) => {
		const action = req.body?.action;
		try {
			if (!['create', 'rotate', 'revoke'].includes(action)) return res.status(400).json({ error: 'Choose create, rotate or revoke.' });
			if (action === 'revoke') return res.json(homeAssistant.revoke());
			const result = action === 'create' ? homeAssistant.create() : homeAssistant.rotate();
			// Returned once. Only its hash is stored, so it cannot be shown again.
			return res.status(action === 'create' ? 201 : 200).json(result);
		} catch (error) {
			return res.status(error.status || 500).json({ error: error.status ? error.message : 'The Home Assistant token could not be changed.' });
		}
	});
	// The assistant switch is the same auth-data/agent.json the media process
	// reads. The gateway is the only writer: this setup page bridges to
	// /api/agent/config so the audit line is produced once, and returns 503
	// rather than writing the file directly when the gateway is down.
	const agentFile = path.join(directory, 'access', 'agent.json');
	const agentDisabled = path.join(directory, 'access', 'agent-disabled');
	const agentModel = process.env.AGENT_MODEL || 'deepseek/deepseek-flash';
	const mainOrigin = `http://127.0.0.1:${Number(process.env.PORT || 8082)}`;
	function agentFileState() {
		try { return { enabled: JSON.parse(readFileSync(agentFile, 'utf8'))?.enabled === true }; }
		catch { return { enabled: false }; }
	}
	async function gatewayAgent(method = 'GET', body) {
		try {
			const response = await fetcher(mainOrigin + '/api/agent/config', {
				method,
				headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Origin: mainOrigin },
				body: body ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(2500),
				redirect: 'error'
			});
			if (!response.ok) { try { await response.body?.cancel(); } catch { /* ignore */ } return null; }
			return await response.json();
		} catch { return null; }
	}
	async function agentStatus() {
		const gateway = await gatewayAgent();
		const file = agentFileState();
		let reachable = false;
		try {
			const response = await fetcher('http://tellybox-agent:49374/api/info', { signal: AbortSignal.timeout(2000), redirect: 'error' });
			reachable = [200, 401, 403].includes(response.status);
			try { await response.body?.cancel(); } catch { /* ignore */ }
		} catch { /* not reachable */ }
		return {
			enabled: gateway?.enabled === true || (gateway === null && file.enabled),
			killSwitch: gateway?.killSwitch === true || existsSync(agentDisabled),
			envDisabled: gateway?.envDisabled === true,
			available: gateway?.available === true || reachable,
			reachable,
			model: gateway?.model || agentModel,
			keyConfigured: typeof gateway?.keyConfigured === 'boolean' ? gateway.keyConfigured : null,
			gateway: gateway !== null
		};
	}
	app.get('/api/setup/agent', async (req, res) => {
		res.set('Cache-Control', 'no-store');
		res.json(await agentStatus());
	});
	app.post('/api/setup/agent', async (req, res) => {
		res.set('Cache-Control', 'no-store');
		if (req.body?.action === 'test') return res.json(await agentStatus());
		if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether the assistant is on.' });
		const gateway = await gatewayAgent('POST', { enabled: req.body.enabled });
		if (!gateway) return res.status(503).json({ error: 'The main Tellybox gateway is not running. Start the new server before changing the assistant.' });
		res.json(await agentStatus());
	});
	// The refresh job on the nightly host gets its own writable ingest token.
	// The route mirrors the Home Assistant lifecycle exactly and is protected
	// by the same owner-session guard on /api/setup.
	app.get('/api/setup/refresh-alert', (req, res) => res.json(refreshAlert.status()));
	app.post('/api/setup/refresh-alert', (req, res) => {
		const action = req.body?.action;
		try {
			if (!['create', 'rotate', 'revoke'].includes(action)) return res.status(400).json({ error: 'Choose create, rotate or revoke.' });
			if (action === 'revoke') return res.json(refreshAlert.revoke());
			const result = action === 'create' ? refreshAlert.create() : refreshAlert.rotate();
			// Returned once. Only its hash is stored, so it cannot be shown again.
			return res.status(action === 'create' ? 201 : 200).json(result);
		} catch (error) {
			return res.status(error.status || 500).json({ error: error.status ? error.message : 'The refresh alert token could not be changed.' });
		}
	});
	app.post('/api/setup/apply', async (req, res) => {
		const config=store.get();
		if (req.body?.revision !== config.revision) return res.status(409).json({error:'Settings changed. Reload and review before applying.'});
		if (config.services.dispatcharr?.enabled && config.services.dispatcharr.location === 'relay') {
			try { assertRelayReady(); } catch (error) { return res.status(error.status || 409).json({ error: error.message }); }
		}
		await apply(config); res.json({ ok: true, runtime: status() });
	});
	app.post('/api/setup/logout', (req, res) => {
		const token = req.get('cookie')?.match(/tellybox_setup=([a-f0-9]{64})/)?.[1]; if (token) sessions.delete(hash(token));
		res.clearCookie('tellybox_setup', { path: '/' }); res.json({ ok: true });
	});
	app.get('/api/setup/relay', (req, res) => res.json(relay.status()));
	app.get('/api/setup/relay-media', (req, res) => {
		if (!relayKeyExists()) return res.json({ configured: false, approved: false, worker: null, enrolment: null });
		const { keys, workers } = relayState();
		return res.json({ configured: true, ...workers.status(), controlKeyId: keys.control.fingerprint, mediaKeyId: keys.media.fingerprint,
			mainControlPublicKey: keys.control.publicPem, mainMediaPublicKey: keys.media.publicPem });
	});
	app.post('/api/setup/relay-media/enrolment', (req, res) => {
		try { return res.status(201).json(relayState().workers.createEnrolment(req.body?.lifetimeSeconds)); }
		catch (error) { return res.status(error.status || 500).json({ error: error.message }); }
	});
	app.post('/api/setup/relay-media/approve', (req, res) => {
		try { return res.json(relayState().workers.approve(String(req.body?.workerId || ''))); }
		catch (error) { return res.status(error.status || 500).json({ error: error.message }); }
	});
	app.post('/api/setup/relay-media/revoke', (req, res) => {
		try { return res.json(relayState().workers.revoke(String(req.body?.workerId || ''))); }
		catch (error) { return res.status(error.status || 500).json({ error: error.message }); }
	});
	app.post('/api/setup/relay-media/rotate', (req, res) => {
		try { return res.json(relayState().workers.rotate(String(req.body?.workerId || ''))); }
		catch (error) { return res.status(error.status || 500).json({ error: error.message }); }
	});
	app.post('/api/setup/relay-media/deployment', (req, res) => {
		try {
			const body = req.body || {}, config = store.get(), { keys } = relayState();
			const localOrigins = [];
			try {
				const local = new URL(config.network.localOrigin);
				for (const host of config.network.localHosts || []) {
					try { localOrigins.push(new URL(local.protocol + '//' + host + (local.port ? ':' + local.port : '')).origin); } catch {}
				}
			} catch {}
			const block = relayMediaCaddyBlock({ mediaPort: body.mediaPort || 18086, localOrigin: config.network.localOrigin, localOrigins });
			// The relay block must land in the public site, not the first `handle {`
			// in a multi-site Caddyfile. A non-hostname origin falls back to the
			// no-site path, which the script warns about.
			let publicHost = '';
			try { publicHost = new URL(config.network.publicOrigin).hostname; } catch {}
			const site = /^[A-Za-z0-9.*_-]+$/.test(publicHost) ? publicHost : '';
			return res.json({ caddy: block,
				caddyScript: scopedCaddyScript({ mediaPort: body.mediaPort || 18086, block, site }),
				mainControlScript: mainWorkerControlScript({ mainPort: 8083 }),
				controlActivationScript: workerActivationScript({ controlPort: body.controlPort || 18087 }),
				...workerDeployment({ worker: { ...body, mainControlKeyFile: '/data/main-control-public.pem' },
					mainControlPublicKey: keys.control.publicPem, mainMediaPublicKey: keys.media.publicPem }) });
		} catch (error) { return res.status(error.status || 500).json({ error: error.message }); }
	});
	app.get('/api/setup/relay/health', async (req, res) => res.json(await remoteHealth()));
	app.post('/api/setup/relay', (req, res) => res.json(relay.save(req.body || {})));
	app.get('/api/setup/relay/plan', (req, res) => res.json(relay.plan()));
	app.post('/api/setup/relay/run', (req, res) => res.json(relay.start(req.body?.action, req.body?.confirmation)));
	app.post('/api/setup/telegram/test', async (req, res) => {
		res.set('Cache-Control', 'no-store');
		// Test the pasted token before it is saved, or the saved token when the
		// field is blank. Only the resolved username is returned; the token is
		// never included in a response or a log line.
		const saved = store.get().services.telegram || {};
		const supplied = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
		const token = supplied || String(saved.token || '').trim();
		if (!token) return res.status(400).json({ ok: false, error: 'Add the bot token from BotFather first.' });
		if (!telegramTokenPattern.test(token)) return res.status(400).json({ ok: false, error: 'Check the bot token from BotFather.' });
		try {
			const response = await fetcher('https://api.telegram.org/bot' + token + '/getMe', { method: 'GET', signal: AbortSignal.timeout(7000), redirect: 'error' });
			let data = null;
			try { data = await response.json(); } catch { /* Telegram returned no JSON. */ }
			if (!response.ok || !data?.ok) return res.json({ ok: false, error: 'Telegram rejected this token. Check it in BotFather.' });
			const username = typeof data.result?.username === 'string' ? data.result.username : '';
			return res.json({ ok: true, username, message: username ? 'Connected as @' + username + '.' : 'Telegram accepted the token.' });
		} catch {
			return res.json({ ok: false, error: 'Could not reach Telegram. Check internet access and try again.' });
		}
	});
	app.post('/api/setup/test/:id', async (req, res) => {
		const s = store.get().services[req.params.id];
		if (!s?.enabled) return res.status(400).json({ error: 'Enable and save the service first.' });
		const probes = { jellyfin: ['/System/Info', { 'X-Emby-Token': s.key }], dispatcharr: [s.key ? '/api/vod/movies/?page_size=1' : '/output/m3u', s.key ? { 'X-API-Key': s.key, Authorization: 'ApiKey ' + s.key } : {}], seerr: ['/api/v1/settings/main', { 'X-Api-Key': s.key }], sonarr: ['/api/v3/system/status', { 'X-Api-Key': s.key }], radarr: ['/api/v3/system/status', { 'X-Api-Key': s.key }] };
		const probe = probes[req.params.id];
		if (!probe) return res.json({ ok: true, verified: false, message: 'Saved. This integration is checked when used; no email, subtitle download or notification was sent.' });
		try {
			const target = new URL(s.url + probe[0]);
			const response = await fetcher(target, { headers: probe[1], signal: AbortSignal.timeout(7000), redirect: 'error' });
			await response.body?.cancel();
			res.json({ ok: response.ok, verified: response.ok, message: response.ok ? 'Connection accepted.' : [401,403].includes(response.status) ? 'Connection reached, but access was refused. Check the key and permissions.' : 'The service was reached but did not accept this check.' });
		} catch { res.json({ ok: false, verified: false, message: s.onThisServer
			? 'Could not reach this service. Check its published host port. A service bound only to host localhost or an unpublished container port is not reachable here.'
			: 'Could not reach this service. Check the address from inside the Tellybox container.' }); }
	});
	app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), 'public'), { index: 'index.html', dotfiles: 'deny' }));
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.status ? error.message : 'The operation could not be completed. Configuration was not reset.' }));
	return { app, store };
}
