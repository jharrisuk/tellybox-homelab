// /agent gateway for Tellybox.
//
// Mount AFTER installAuth(): the auth layer has already resolved
// req.jserverLocal, req.jserverApp, req.jserverViewer and req.jserverOwner.
//
// Roles (locked):
//   local browser or approved admin app -> `admin` agent, raw output, can reply
//   approved viewer app / remote browser -> `family` agent, redacted, no reply
//
// The OpenCode server itself listens on loopback (or the private compose
// network) only. This module is the only door.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_PROMPT = 2_000;

// Appended to a viewer session on top of the `family` agent config. The
// session rules are the last word even if the config is edited: order matters,
// and the sensitive denies go last.
export const VIEWER_RULES = [
	{ action: '*', resource: '*', effect: 'deny' },
	{ action: 'shell', resource: '*', effect: 'deny' },
	{ action: 'bash', resource: '*', effect: 'deny' },
	{ action: 'edit', resource: '*', effect: 'deny' },
	{ action: 'write', resource: '*', effect: 'deny' },
	{ action: 'patch', resource: '*', effect: 'deny' },
	{ action: 'subagent', resource: '*', effect: 'deny' },
	{ action: 'task', resource: '*', effect: 'deny' },
	{ action: 'webfetch', resource: '*', effect: 'deny' },
	{ action: 'question', resource: '*', effect: 'allow' },
	{ action: 'tellybox_*', resource: '*', effect: 'allow' },
	{ action: 'tellybox_playback_diagnose', resource: '*', effect: 'deny' },
	{ action: 'tellybox_status_report', resource: '*', effect: 'deny' },
	{ action: 'tellybox_account_expiry', resource: '*', effect: 'deny' },
	{ action: 'tellybox_download_remove', resource: '*', effect: 'deny' },
	{ action: 'tellybox_download_pause', resource: '*', effect: 'deny' },
	{ action: 'tellybox_download_recheck', resource: '*', effect: 'deny' },
	{ action: 'tellybox_request_title', resource: '*', effect: 'deny' },
	{ action: 'tellybox_bandwidth_limit', resource: '*', effect: 'deny' },
	{ action: 'shell', resource: '*curl*', effect: 'deny' },
	{ action: 'shell', resource: '*wget*', effect: 'deny' },
	{ action: 'read', resource: '*auth-data*', effect: 'deny' },
	{ action: 'read', resource: '*secrets*', effect: 'deny' },
	{ action: 'read', resource: '*.env', effect: 'deny' },
	{ action: 'read', resource: '*.env.*', effect: 'deny' },
	{ action: 'read', resource: '*proc*environ*', effect: 'deny' },
	{ action: 'read', resource: '*insights*', effect: 'deny' },
	{ action: 'read', resource: '*arr.json', effect: 'deny' },
	{ action: 'shell', resource: '*proc*environ*', effect: 'deny' },
	{ action: 'external_directory', resource: '*', effect: 'deny' }
];
const VIEWER_RULES_SIGNATURE = JSON.stringify(VIEWER_RULES);

const PATTERNS = [
	// Assignment form. Match the identifier suffix regardless of prefix so
	// DEEPSEEK_API_KEY=, TELLYBOX_TOOL_TOKEN= and OPENCODE_PASSWORD= are all
	// covered, plus JSON-style apiKey/token/password/secret keys.
	[/(\b[A-Za-z0-9_]*(?:API[_-]?KEY|TOKEN|PASSWORD|SECRET|KEY)[A-Za-z0-9_]*\b\s*[=:]\s*)([^\s,;]+)/gi, '$1[redacted]'],
	[/(\"(?:[A-Za-z0-9_]*?(?:api[_-]?key|token|password|secret|key)[A-Za-z0-9_]*)\"\s*:\s*\")([^\"]*)(\")/gi, '$1[redacted]$3'],
	[/(\\\"(?:[A-Za-z0-9_]*?(?:api[_-]?key|token|password|secret|key)[A-Za-z0-9_]*)\\\"\s*:\s*\\\")([^\\\"]*)(\\\")/gi, '$1[redacted]$3'],
	[/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, 'Bearer [redacted]'],
	[/\b(?:bearer|token|password|secret|api[_-]?key)\b\s*[=:]\s*\S+/gi, '[redacted]'],
	[/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[redacted]@'],
	[/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
	[/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]'],
	[/\/(?:home|srv|opt|var\/lib)\/[^\s"'`)]+/g, '[path]']
];

const SECRET_KEY = /(?:api[_-]?key|token|password|secret|key)/i;

export function scrubText(text) {
	let value = String(text ?? '');
	for (const [pattern, replacement] of PATTERNS) value = value.replace(pattern, replacement);
	return value;
}

export function scrub(value, depth = 0) {
	if (depth > 6) return '[omitted]';
	if (typeof value === 'string') return value.length > 4_000 ? scrubText(value.slice(0, 4_000)) + '…' : scrubText(value);
	if (Array.isArray(value)) return value.map(item => scrub(item, depth + 1));
	if (value && typeof value === 'object') {
		const result = {};
		for (const [key, item] of Object.entries(value)) result[key] = SECRET_KEY.test(key) ? '[redacted]' : scrub(item, depth + 1);
		return result;
	}
	return value;
}

// The message contract the Android app relies on: a finished assistant
// message carries `type: 'assistant'`, a `content` array of parts (the answer
// lives in the `text` of the text parts), and a numeric `time.completed`
// (epoch ms). OpenCode V2 marks `time.completed` optional on
// Session.Message.Assistant: it is absent while the run is still going and
// appears when the message finishes. The gateway passes messages through
// untouched; this predicate is the shape the running derivation and the tests
// pin down.
export function isFinishedAssistant(message) {
	return message?.type === 'assistant'
		&& Array.isArray(message.content)
		&& typeof message.time?.completed === 'number'
		&& Number.isFinite(message.time.completed);
}

function readJson(file, fallback) {
	try { return JSON.parse(readFileSync(file, 'utf8')); }
	catch { return fallback; }
}

function writeJson(file, value) {
	writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 });
	renameSync(file + '.tmp', file);
}

export function installAgent(app, options) {
	const {
		directory,
		publicDirectory,
		client,
		workspace,
		publicOrigin = '',
		// Deploy-time hard off. `AGENT_ENABLED=0` wins over the persisted
		// agent.json switch. The persisted switch is the normal control.
		envDisabled = false,
		// Owner decision: family is restricted. Admin is full. Set
		// fullFamily:true only if you deliberately want viewers to have a
		// shell; the `family` profile is the default for a reason.
		fullFamily = false,
		viewerLimit = { hour: 12, day: 60 },
		adminLimit = { hour: 120, day: 600 },
		dailyBudgetUsd = Number(process.env.AGENT_DAILY_BUDGET_USD || 5),
		clock = Date.now
	} = options;

	const configFile = path.join(directory, 'agent.json');
	const sessionsFile = path.join(directory, 'agent-sessions.json');
	const historyFile = path.join(directory, 'agent-history.json');
	const auditFile = path.join(directory, 'agent-audit.jsonl');
	const killFile = path.join(directory, 'agent-disabled');
	// Default off. The owner opts in from Settings, and the change is audited.
	// The OpenCode password and model key never live here.
	let config = readJson(configFile, { enabled: false });
	if (typeof config?.enabled !== 'boolean') config = { enabled: false };
	const sessions = new Map(Object.entries(readJson(sessionsFile, {}))); // owner -> { id, agent }
	// owner -> { sessionID, since }: the newest ask this process accepted with
	// 202, and the clock reading taken just before the prompt was queued.
	// /api/agent/state derives `running` from this record plus the message
	// contract above. In-memory only: a gateway restart forgets in-flight runs
	// and reports running:false until the next accepted ask.
	const accepted = new Map();
	const usage = new Map();
	// Owner -> newest-first list of { id, agent, title, updated, preview, questions }.
	// Metadata only: the transcript itself is read from the runtime on demand and
	// never stored here.
	const HISTORY_MAX = 20;
	const MAX_TRANSCRIPT_ROWS = 100;
	let history = readJson(historyFile, {});
	if (!history || typeof history !== 'object' || Array.isArray(history)) history = {};

	const killSwitch = () => existsSync(killFile);
	const enabledNow = () => !killSwitch() && !envDisabled && config.enabled === true;

	// Credential-first, same rule as app-access.mjs: an approved app token
	// keeps its own role even when the request comes from the home network.
	// A viewer app on the LAN must not inherit admin from `jserverLocal`;
	// only a plain local browser (no app credential) gets implicit admin.
	const isAdmin = req => (req.get('authorization') || req.get('x-jserver-app'))
		? req.jserverApp?.role === 'admin'
		: Boolean(req.jserverLocal);
	const roleOf = req => (isAdmin(req) ? 'admin' : 'viewer');
	const ownerOf = req => req.jserverOwner || 'local';
	const agentOf = req => (isAdmin(req) || fullFamily ? 'admin' : 'family');

	function audit(req, type, data) {
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			appendFileSync(auditFile, JSON.stringify({
				time: Date.now(),
				type,
				role: roleOf(req),
				actor: req.jserverViewer?.deviceName || req.jserverViewer?.personName || 'local',
				...data
			}) + '\n', { mode: 0o600 });
		} catch {
			// Audit must never break a request. A full disk is logged elsewhere.
		}
	}

	function sameOrigin(req) {
		// A bearer app token is not a cookie, so ambient CSRF does not apply.
		// Check the actual credential headers, not the resolved role: a local
		// browser has no app token and must still send Origin.
		if (req.get('authorization') || req.get('x-jserver-app')) return true;
		const from = req.get('origin');
		return Boolean(from) && (from === req.jserverOrigin || (publicOrigin && from === publicOrigin));
	}

	function saveSessions() {
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeJson(sessionsFile, Object.fromEntries(sessions));
		} catch { /* session reuse is best-effort */ }
	}

	function saveHistory() {
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeJson(historyFile, history);
		} catch { /* history is best-effort */ }
	}

	// Keep a short, redacted listing entry per session. Full prompts and answers
	// stay in the runtime; history is a pointer plus a scannable label.
	function remember(owner, state, text) {
		const list = Array.isArray(history[owner]) ? history[owner] : [];
		const now = clock();
		const clean = scrubText(text).replace(/\s+/g, ' ').trim();
		const existing = list.find(entry => entry?.id === state.id);
		if (existing) {
			existing.updated = now;
			existing.questions = Number(existing.questions || 0) + 1;
			existing.preview = clean.slice(0, 80);
			existing.agent = state.agent;
		} else {
			list.unshift({
				id: state.id,
				agent: state.agent,
				title: clean.slice(0, 48) || 'Chat',
				preview: clean.slice(0, 80),
				updated: now,
				questions: 1
			});
		}
		history[owner] = list.slice(0, HISTORY_MAX);
		saveHistory();
	}

	function historyFor(owner) {
		return (Array.isArray(history[owner]) ? history[owner] : [])
			.filter(entry => entry && typeof entry.id === 'string')
			.slice(0, HISTORY_MAX);
	}

	function ownsSession(owner, sessionID) {
		if (!/^[A-Za-z0-9_-]{3,80}$/.test(sessionID)) return false;
		if (sessions.get(owner)?.id === sessionID) return true;
		return historyFor(owner).some(entry => entry.id === sessionID);
	}

	function usageState(owner) {
		let state = usage.get(owner);
		if (!state) {
			state = { hour: 0, hourUntil: 0, day: 0, dayUntil: 0, costDay: '', costUsd: 0, costBySession: new Map() };
			usage.set(owner, state);
		}
		if (!(state.costBySession instanceof Map)) state.costBySession = new Map();
		return state;
	}

	function utcDay(now = clock()) {
		return new Date(now).toISOString().slice(0, 10);
	}

	function costState(owner) {
		const state = usageState(owner);
		const day = utcDay();
		if (state.costDay !== day) {
			state.costDay = day;
			state.costUsd = 0;
			// Keep costBySession: the OpenCode session cost is cumulative for the
			// life of the session. Clearing it would make day 2 see the whole
			// session cost as a fresh delta and block forever.
		}
		return state;
	}

	function take(owner, role) {
		const now = clock();
		const cap = role === 'admin' ? adminLimit : viewerLimit;
		const state = usageState(owner);
		if (!state.hourUntil || now > state.hourUntil) { state.hour = 0; state.hourUntil = now + HOUR; }
		if (!state.dayUntil || now > state.dayUntil) { state.day = 0; state.dayUntil = now + DAY; }
		if (state.hour >= cap.hour || state.day >= cap.day) return false;
		state.hour++;
		state.day++;
		return true;
	}

	// The DeepSeek console cap is authoritative. This is a local backstop that
	// reads the session's cumulative cost before the next prompt and stops at
	// the configured UTC-day budget. The delta is audited as a number only.
	async function budgetCheck(req, session) {
		const budget = Number(dailyBudgetUsd);
		if (!Number.isFinite(budget) || budget <= 0) return { ok: true, budget: 0, spent: 0 };
		const state = costState(ownerOf(req));
		let cost = null;
		try {
			const info = await client.session(session.id);
			cost = Number(info?.cost ?? info?.data?.cost);
		} catch { cost = null; }
		// A failed read must not reset the per-session baseline: doing so would
		// re-count the whole session on the next successful read. Skip the update.
		if (cost === null || !Number.isFinite(cost) || cost < 0) {
			if (state.costUsd >= budget) return { ok: false, budget, spent: state.costUsd };
			return { ok: true, budget, spent: state.costUsd, unverified: true };
		}
		const previous = Number(state.costBySession.get(session.id) || 0);
		const delta = Math.max(0, cost - previous);
		state.costBySession.set(session.id, cost);
		state.costUsd += delta;
		if (delta > 0) audit(req, 'cost', { cost: delta });
		if (state.costUsd >= budget) return { ok: false, budget, spent: state.costUsd };
		return { ok: true, budget, spent: state.costUsd };
	}

	async function sessionFor(req) {
		const owner = ownerOf(req);
		const agent = agentOf(req);
		const existing = sessions.get(owner);
		if (existing?.agent === agent && existing.id) {
			// Family rules can tighten between releases. A persisted session keeps
			// the permissions it was created with, so recreate an older one rather
			// than reuse a runtime that still has weaker rules.
			if (agent !== 'family' || existing.rules === VIEWER_RULES_SIGNATURE) return existing;
			sessions.delete(owner);
			saveSessions();
		}
		const created = await client.create({
			agent,
			directory: workspace,
			title: agent === 'admin' ? 'Tellybox admin' : 'Tellybox help',
			...(agent === 'family' ? { permissions: VIEWER_RULES } : {})
		});
		if (!created?.id) throw new Error('The assistant did not return a session.');
		const state = { id: created.id, agent, ...(agent === 'family' ? { rules: VIEWER_RULES_SIGNATURE } : {}) };
		sessions.set(owner, state);
		saveSessions();
		return state;
	}

	async function askOnce(req, text, existing) {
		const state = existing || await sessionFor(req);
		try {
			await client.prompt(state.id, text);
		} catch (error) {
			// A restarted OpenCode loses the in-memory view of old sessions.
			// Recreate once, then let the caller report a real failure.
			if (error?.status !== 404) throw error;
			sessions.delete(ownerOf(req));
			saveSessions();
			const next = await sessionFor(req);
			await client.prompt(next.id, text);
			return next;
		}
		return state;
	}

	// Completion proof for an accepted run: read the same messages the app
	// reads and look at the newest assistant message. It proves completion only
	// when it is finished (numeric time.completed) at or after the acceptance
	// clock reading, so a previous turn's answer can never clear a newer run.
	// A failed, slow or missing read proves nothing and keeps running:true.
	const PROOF_WAIT = 1_800;
	const proofReads = new Map(); // owner -> { sessionID, since, promise }
	function completionProven(owner, sessionID, since) {
		let entry = proofReads.get(owner);
		if (!entry || entry.sessionID !== sessionID || entry.since !== since) {
			const promise = Promise.resolve().then(() => client.messages(sessionID)).then(result => {
				const rows = Array.isArray(result?.data) ? result.data : [];
				for (let index = rows.length - 1; index >= 0; index -= 1) {
					const message = rows[index];
					if (message?.type !== 'assistant') continue;
					return isFinishedAssistant(message) && message.time.completed >= since;
				}
				return false;
			}).catch(() => false);
			entry = { sessionID, since, promise };
			proofReads.set(owner, entry);
			// Concurrent state polls share one read; drop it once settled so the
			// next poll reads fresh messages.
			promise.then(() => { if (proofReads.get(owner) === entry) proofReads.delete(owner); });
		}
		// The state route must answer even when the runtime hangs: the read gets
		// a bounded wait, and a timeout counts as "not proven".
		return Promise.race([
			entry.promise,
			new Promise(resolve => { const timer = setTimeout(() => resolve(false), PROOF_WAIT); timer.unref?.(); })
		]);
	}

	async function runningNow(req) {
		const owner = ownerOf(req);
		for (;;) {
			const session = sessions.get(owner);
			const record = accepted.get(owner);
			if (!session || !record || record.sessionID !== session.id) {
				accepted.delete(owner);
				return false;
			}
			if (!await completionProven(owner, session.id, record.since)) return true;
			// Proven. Clear only the record we proved: a newer ask may have landed
			// while the read was in flight, and it gets its own check.
			if (accepted.get(owner) === record) {
				accepted.delete(owner);
				return false;
			}
		}
	}

	// A short health memo so every page load does not wait on OpenCode. The
	// config route must answer within two seconds even when the runtime is down.
	let health = { at: 0, ok: false, version: '', keyConfigured: null };
	async function availableNow() {
		if (Date.now() - health.at < 10_000) return health.ok;
		const [info, integration] = await Promise.allSettled([
			client.info(AbortSignal.timeout(1_800)),
			client.integration('deepseek', workspace, AbortSignal.timeout(1_800))
		]);
		const infoOk = info.status === 'fulfilled';
		// /api/provider and /api/model are not readiness signals in OpenCode V2:
		// both can be empty or static while a prompt succeeds. The integration
		// record lists the env/key connection actually in use.
		const connections = integration.status === 'fulfilled' && Array.isArray(integration.value?.connections)
			? integration.value.connections
			: null;
		const keyConfigured = connections === null ? null : connections.length > 0;
		health = { at: Date.now(), ok: infoOk, version: infoOk ? String(info.value?.version || '') : '', keyConfigured };
		return health.ok;
	}

	async function configState() {
		await availableNow();
		return {
			enabled: enabledNow(),
			killSwitch: killSwitch(),
			envDisabled: Boolean(envDisabled),
			available: health.ok,
			model: process.env.AGENT_MODEL || 'deepseek/deepseek-flash',
			keyConfigured: health.keyConfigured
		};
	}

	app.get(['/agent', '/agent.html'], (req, res) => {
		res.setHeader('Cache-Control', 'no-store');
		res.sendFile(path.join(publicDirectory, 'agent.html'));
	});

	app.get('/api/agent/state', async (req, res) => {
		res.setHeader('Cache-Control', 'no-store');
		const session = sessions.get(ownerOf(req));
		// `running` is additive: every existing field keeps its meaning. The
		// proof read runs beside the health memo so a hung runtime cannot
		// stretch this route past the bounded wait.
		const [config, running] = await Promise.all([configState(), runningNow(req)]);
		res.json({
			role: roleOf(req),
			agent: agentOf(req),
			...config,
			sessionID: session?.id || null,
			running,
			version: health.version || '',
			fullFamily
		});
	});

	app.get('/api/agent/config', async (req, res) => {
		res.setHeader('Cache-Control', 'no-store');
		if (!isAdmin(req)) return res.status(403).json({ error: 'Only an administrator can read the assistant setting.' });
		res.json(await configState());
	});

	app.post('/api/agent/config', async (req, res) => {
		if (!isAdmin(req)) return res.status(403).json({ error: 'Only an administrator can change the assistant.' });
		if (!sameOrigin(req) || !req.is('application/json')) return res.status(403).json({ error: 'Open this page directly in Tellybox and try again.' });
		if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether the assistant is on.' });
		config = { enabled: req.body.enabled };
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeJson(configFile, config);
		} catch {
			return res.status(500).json({ error: 'The assistant setting could not be saved.' });
		}
		audit(req, 'agent_config', { enabled: config.enabled });
		res.json(await configState());
	});

	app.post('/api/agent/ask', async (req, res) => {
		if (!sameOrigin(req)) return res.status(403).json({ error: 'Open this page directly in Tellybox and try again.' });
		if (!req.is('application/json')) return res.status(415).json({ error: 'A JSON request is required.' });
		if (!enabledNow()) return res.status(503).json({ error: 'The assistant is switched off.' });
		const text = req.body?.text;
		if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT) {
			return res.status(400).json({ error: `Ask between 1 and ${MAX_PROMPT} characters.` });
		}
		const role = roleOf(req);
		try {
			let state = await sessionFor(req);
			const budget = await budgetCheck(req, state);
			if (!budget.ok) {
				audit(req, 'budget_blocked', { spent: budget.spent, budget: budget.budget });
				return res.status(429).json({ error: `Daily assistant budget of $${budget.budget} reached. Try again after midnight UTC.` });
			}
			if (!take(ownerOf(req), role)) return res.status(429).json({ error: 'Too many questions. Try again later.' });
			// Take the clock reading before the prompt is queued: any message this
			// run produces is stamped at or after it.
			const since = clock();
			state = await askOnce(req, text.trim(), state);
			accepted.set(ownerOf(req), { sessionID: state.id, since });
			remember(ownerOf(req), state, text.trim());
			audit(req, 'ask', { sessionID: state.id, agent: state.agent, preview: scrubText(text.trim()).slice(0, 200) });
			health = { ...health, at: Date.now(), ok: true };
			res.status(202).json({ sessionID: state.id, agent: state.agent, role });
		} catch {
			audit(req, 'ask_failed', { error: 'agent_unreachable' });
			res.status(502).json({ error: 'The assistant is not reachable right now.' });
		}
	});

	app.post('/api/agent/stop', async (req, res) => {
		if (!sameOrigin(req)) return res.status(403).json({ error: 'Open this page directly in Tellybox and try again.' });
		const state = sessions.get(ownerOf(req));
		if (!state) return res.status(409).json({ error: 'Nothing is running.' });
		const record = accepted.get(ownerOf(req));
		try {
			await client.interrupt(state.id);
			// The runtime acknowledged the stop: either it interrupted the run or
			// nothing was running in it. Either way the accepted run is over. Keep
			// a newer acceptance that landed while the interrupt was in flight.
			if (accepted.get(ownerOf(req)) === record) accepted.delete(ownerOf(req));
			audit(req, 'stop', { sessionID: state.id });
			res.json({ ok: true });
		} catch (error) {
			if (error?.status === 404) {
				sessions.delete(ownerOf(req));
				accepted.delete(ownerOf(req));
				saveSessions();
				return res.status(409).json({ error: 'Nothing is running.' });
			}
			res.status(502).json({ error: 'Could not stop the run.' });
		}
	});

	// Only an admin can answer a permission prompt. Viewers never see one:
	// their session rules are allow/deny, not ask. If fullFamily is enabled,
	// the owner has accepted that viewers can approve their own shell prompts.
	app.post('/api/agent/permission', async (req, res) => {
		if (!isAdmin(req) && !fullFamily) return res.status(403).json({ error: 'Only an administrator can approve actions.' });
		if (!sameOrigin(req) || !req.is('application/json')) return res.status(403).json({ error: 'Open this page directly in Tellybox and try again.' });
		const { sessionID, requestID } = req.body || {};
		const decision = req.body?.decision ?? req.body?.reply;
		if (!['once', 'always', 'reject'].includes(decision)) return res.status(400).json({ error: 'Choose once, always or reject.' });
		if (typeof sessionID !== 'string' || typeof requestID !== 'string') return res.status(400).json({ error: 'Missing request.' });
		const state = sessions.get(ownerOf(req));
		if (!state || state.id !== sessionID) return res.status(403).json({ error: 'That request belongs to another session.' });
		try {
			await client.reply(sessionID, requestID, decision);
			audit(req, 'permission', { sessionID, requestID, reply: decision });
			res.json({ ok: true });
		} catch {
			res.status(502).json({ error: 'The request expired or the agent is unreachable.' });
		}
	});

	app.get('/api/agent/messages', async (req, res) => {
		if (!enabledNow()) return res.status(503).json({ error: 'The assistant is switched off.' });
		const state = sessions.get(ownerOf(req));
		if (!state) return res.status(409).json({ error: 'Ask a question first.' });
		try {
			const result = await client.messages(state.id);
			const messages = Array.isArray(result?.data) ? result.data : [];
			const raw = isAdmin(req) || fullFamily;
			res.json({ messages: raw ? messages : scrub(messages), cursor: result?.cursor || null });
		} catch {
			res.status(502).json({ error: 'The assistant is not reachable right now.' });
		}
	});

	app.get('/api/agent/history', (req, res) => {
		if (!enabledNow()) return res.status(503).json({ error: 'The assistant is switched off.' });
		res.setHeader('Cache-Control', 'no-store');
		const owner = ownerOf(req);
		const current = sessions.get(owner)?.id || null;
		res.json({
			sessions: historyFor(owner)
				.filter(entry => entry.id !== current)
				.map(entry => ({
					id: entry.id,
					title: String(entry.title || 'Chat').slice(0, 60),
					updated: Number(entry.updated) || 0,
					preview: String(entry.preview || '').slice(0, 120),
					questions: Number(entry.questions) || 1,
					agent: entry.agent === 'admin' ? 'admin' : 'family'
				}))
		});
	});

	app.post('/api/agent/new', async (req, res) => {
		if (!sameOrigin(req)) return res.status(403).json({ error: 'Open this page directly in Tellybox and try again.' });
		if (!enabledNow()) return res.status(503).json({ error: 'The assistant is switched off.' });
		const owner = ownerOf(req);
		const state = sessions.get(owner);
		if (state) {
			// Stop the run before forgetting it. Dropping the mapping first would
			// abandon a live answer that keeps running (and spending) unseen.
			try {
				await client.interrupt(state.id);
			} catch (error) {
				// A 404 means the runtime already forgot it; carry on and clear.
				if (error?.status !== 404) {
					return res.status(502).json({ error: 'The current answer could not be stopped. Try again.' });
				}
			}
			// The metadata entry stays in history; the live session is forgotten so
			// the next ask starts a fresh one.
			sessions.delete(owner);
			accepted.delete(owner);
			saveSessions();
			audit(req, 'agent_new', { sessionID: state.id });
		}
		res.json({ ok: true });
	});

	// Read-only transcript for a chat this caller owns. Text parts only: tool
	// inputs, credentials and raw payloads are never returned.
	app.get('/api/agent/transcript', async (req, res) => {
		if (!enabledNow()) return res.status(503).json({ error: 'The assistant is switched off.' });
		const sessionID = String(req.query?.session || '');
		const owner = ownerOf(req);
		if (!ownsSession(owner, sessionID)) return res.status(404).json({ error: 'That chat is not available.' });
		try {
			const result = await client.messages(sessionID);
			const rows = Array.isArray(result?.data) ? result.data : [];
			const raw = isAdmin(req) || fullFamily;
			const messages = [];
			for (const message of rows.slice(-MAX_TRANSCRIPT_ROWS)) {
				if (message?.type === 'user' && typeof message.text === 'string' && message.text.trim()) {
					const text = message.text.slice(0, 8_000);
					messages.push({ role: 'user', text: raw ? text : scrubText(text) });
					continue;
				}
				if (message?.type !== 'assistant' || !Array.isArray(message.content)) continue;
				const text = message.content
					.filter(part => part?.type === 'text' && typeof part.text === 'string')
					.map(part => part.text)
					.join('\n')
					.trim()
					.slice(0, 8_000);
				if (!text) continue;
				messages.push({ role: 'assistant', text: raw ? text : scrubText(text) });
			}
			res.setHeader('Cache-Control', 'no-store');
			res.json({ session: sessionID, messages: messages.slice(-MAX_TRANSCRIPT_ROWS) });
		} catch (error) {
			if (error?.status === 404) return res.status(404).json({ error: 'That chat is no longer available.' });
			res.status(502).json({ error: 'The assistant is not reachable right now.' });
		}
	});

	app.get('/api/agent/audit', (req, res) => {
		if (!isAdmin(req)) return res.status(403).json({ error: 'Only an administrator can read the agent audit.' });
		let lines = [];
		try {
			lines = readFileSync(auditFile, 'utf8').trim().split('\n').slice(-100).map(line => {
				try { return JSON.parse(line); } catch { return null; }
			}).filter(Boolean);
		} catch {
			lines = [];
		}
		res.json({ events: lines });
	});

	// SSE proxy. Volatile by contract: a slow consumer loses events, so the
	// page also re-reads messages on reconnect.
	app.get('/api/agent/events', async (req, res) => {
		if (!enabledNow()) return res.status(503).json({ error: 'The assistant is switched off.' });
		const state = sessions.get(ownerOf(req));
		if (!state) return res.status(409).json({ error: 'Ask a question first.' });
		const raw = isAdmin(req) || fullFamily;
		res.writeHead(200, {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-store',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		});
		const abort = new AbortController();
		const close = () => abort.abort();
		req.on('close', close);
		res.on('close', close);
		const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch { /* closed */ } }, 15_000);

		// Viewer deltas are buffered and scrubbed as one string when the turn
		// ends. Scrubbing each upstream chunk lets a secret, IP or path that is
		// split across chunk boundaries slip through: neither half matches on
		// its own. Admin/raw clients keep the chunk-by-chunk stream.
		let pendingDelta = '';
		const writeEvent = (type, data) => {
			try { res.write(`event: agent\ndata: ${JSON.stringify({ type, data })}\n\n`); } catch { /* closed */ }
		};
		const flushDelta = () => {
			if (raw || !pendingDelta) return;
			const text = scrubText(pendingDelta);
			pendingDelta = '';
			// Emit only the session id and the fully scrubbed text. Never spread
			// the raw upstream delta: a future/alternative field could carry an
			// unscrubbed copy alongside the replaced `delta`.
			writeEvent('session.text.delta', { sessionID: state.id, delta: text });
		};

		try {
			const upstream = await client.events([
				'session.text.delta', 'session.text.ended',
				'session.tool.called', 'session.tool.success', 'session.tool.failed',
				'session.execution.succeeded', 'session.execution.failed', 'session.idle',
				'permission.asked'
			], abort.signal);
			if (!upstream.ok) throw new Error(`stream ${upstream.status}`);
			const reader = upstream.body.getReader();
			const decoder = new TextDecoder();
			let buffer = '';
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
				let split;
				while ((split = buffer.indexOf('\n\n')) >= 0) {
					const frame = buffer.slice(0, split);
					buffer = buffer.slice(split + 2);
					const data = frame.split('\n').find(line => line.startsWith('data:'));
					if (!data) continue;
					let event;
					try { event = JSON.parse(data.slice(5).trim()); } catch { continue; }
					if (event?.data?.sessionID !== state.id) continue;
					if (event.type === 'permission.asked' && !raw) continue;
					if (!raw) {
						if (event.type === 'session.text.delta') {
							pendingDelta += String(event.data?.delta ?? '');
							continue;
						}
						if (event.type === 'session.text.ended'
							|| event.type === 'session.idle'
							|| event.type === 'session.execution.succeeded'
							|| event.type === 'session.execution.failed') {
							// Flush the whole turn before the terminal event so the
							// client sees text first, then the finish/idle signal.
							flushDelta();
						}
					}
					writeEvent(event.type, raw ? event.data : scrub(event.data));
				}
			}
		} catch {
			if (!abort.signal.aborted) {
				writeEvent('error', { message: 'The agent stream stopped.' });
			}
		} finally {
			// Best effort when the stream closes before a terminal event: the
			// buffered tail still gets one fully scrubbed delta.
			flushDelta();
			clearInterval(keepalive);
			try { res.end(); } catch { /* closed */ }
		}
	});
}
