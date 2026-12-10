import {locationChoice} from './service-location.mjs';
import {notificationMode,withNotificationMode} from './notification-mode.mjs';
const $ = selector => document.querySelector(selector);
let model, specs, dirty = false, relayInfo = {}, relayMediaInfo = {};
const el = (tag, text, className) => { const n = document.createElement(tag); if (text) n.textContent = text; if (className) n.className = className; return n; };
const message = text => { $('#message').textContent = text; };
async function request(route, body) {
	const response = await fetch('/api/setup/' + route, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
	const data = await response.json(); if (!response.ok) throw Error(data.error || 'Could not complete this action.'); return data;
}
function input(labelText, value, type, hint, key) {
	const label = el('label', labelText), control = el('input'); control.type = type === 'secret' ? 'password' : type === 'boolean' ? 'checkbox' : type;
	if (type === 'boolean') control.checked = value === true; else control.value = value || '';
	if (key) control.dataset.key = key;
	control.setAttribute('form', 'configuration');
	if (type === 'secret') control.autocomplete = 'new-password';
	label.append(control); if (hint) label.append(el('small', hint)); return label;
}
function markDirty() { dirty = true; $('#saveStatus').textContent = 'Unsaved changes'; }
function telegramReportControls(data) {
	const reports = data?.reports || {}, quiet = reports.quietHours || {}, block = el('div', '', 'telegram-reports');
	block.append(el('h4', 'Status reports'), el('p', 'Reports include service state and counts, never tokens or emails.', 'field-note'));
	const toggle = (text, key, value) => {
		const label = el('label', text), control = el('input');
		control.type = 'checkbox'; control.checked = value !== false; control.dataset.report = key;
		control.setAttribute('form', 'configuration'); label.prepend(control); block.append(label);
	};
	toggle('Send a status report', 'enabled', reports.enabled);
	const frequency = el('label', 'How often'), select = el('select');
	select.dataset.report = 'frequency'; select.setAttribute('form', 'configuration');
	for (const [value, text] of [['off', 'Off'], ['hourly', 'Hourly'], ['6h', 'Every 6 hours'], ['daily', 'Daily']]) {
		const option = el('option', text); option.value = value; select.append(option);
	}
	select.value = ['off', 'hourly', '6h', 'daily'].includes(reports.frequency) ? reports.frequency : 'daily';
	frequency.append(select); block.append(frequency);
	toggle('Send immediately when something fails', 'onFailure', reports.onFailure);
	toggle('Warn about expiring accounts', 'expiryWarnings', reports.expiryWarnings);
	const quietFields = el('div', '', 'fields');
	for (const [key, text, value] of [['quietStart', 'Quiet hours start', quiet.start], ['quietEnd', 'Quiet hours end', quiet.end]]) {
		const label = el('label', text), control = el('input');
		control.type = 'time'; control.dataset.report = key; control.value = value || '';
		control.setAttribute('form', 'configuration'); label.append(control); quietFields.append(label);
	}
	block.append(quietFields, el('p', 'Leave quiet hours blank for no quiet period.', 'field-note'));
	return block;
}
function fieldLabel(fields, key) { return [...fields.querySelectorAll('label')].find(label => label.querySelector('[data-key="' + key + '"]')); }
function relayAutoAddresses() {
	const ip = relayInfo?.connection?.relayTailscaleIp || '';
	return { metadata: ip ? 'http://' + ip + ':9191' : '', worker: 'http://host.containers.internal:9191' };
}
function urlPort(value, fallback) {
	try { const url = new URL(value); return url.port || fallback; } catch { return fallback; }
}
function withPort(value, port) {
	try { const url = new URL(value); url.port = String(port); return url.origin; } catch { return value; }
}
function dispatcharrLocation(data) {
	if (['onThisServer', 'relay', 'anotherServer'].includes(data.location)) return data.location;
	if (data.onThisServer === true) return 'onThisServer';
	if (data.onThisServer === false) return 'anotherServer';
	if (data.execution === 'relay') return 'relay';
	return data.url ? 'anotherServer' : 'onThisServer';
}
function applyDispatcharrLocation(card, spec, data, fields) {
	const auto = relayAutoAddresses(), urlLabel = fieldLabel(fields, 'url'), relayMetadata = fields.querySelector('[data-key="relayMetadataUrl"]'),
		relayUrl = fields.querySelector('[data-key="relayUrl"]'), relayMetadataLabel = fieldLabel(fields, 'relayMetadataUrl'), relayUrlLabel = fieldLabel(fields, 'relayUrl');
	const select = el('select'); select.dataset.location = spec.id; select.setAttribute('form', 'configuration');
	for (const [value, label] of [['onThisServer', 'On this server'], ['relay', 'On relay'], ['anotherServer', 'Another server']]) {
		const option = el('option', label); option.value = value;
		if (value === 'relay' && !relayMediaInfo.approved) option.disabled = true;
		select.append(option);
	}
	const choice = el('label', 'Where Dispatcharr runs'); choice.append(select, el('small', relayMediaInfo.approved ? 'On relay uses the registered private relay address. No address entry is needed.' : 'On relay becomes available after the worker enrolment is approved.'));
	const location = dispatcharrLocation(data); select.value = location;
	if (!relayMetadata.value && (auto.metadata || data.url)) relayMetadata.value = auto.metadata || data.url;
	if (!relayUrl.value && auto.worker) relayUrl.value = auto.worker;
	const advanced = el('details', '', 'advanced-address'), advancedTitle = el('summary', 'Advanced: nonstandard ports only');
	const metadataPort = el('input'); metadataPort.type = 'number'; metadataPort.min = '1'; metadataPort.max = '65535'; metadataPort.value = urlPort(relayMetadata.value, '9191'); metadataPort.setAttribute('form', 'configuration');
	const workerPort = el('input'); workerPort.type = 'number'; workerPort.min = '1'; workerPort.max = '65535'; workerPort.value = urlPort(relayUrl.value, '9191'); workerPort.setAttribute('form', 'configuration');
	const metadataPortLabel = el('label', 'Relay metadata port'); metadataPortLabel.append(metadataPort);
	const workerPortLabel = el('label', 'Worker Dispatcharr port'); workerPortLabel.append(workerPort);
	const advancedBody = el('div'); advancedBody.append(el('p', 'Leave these at the checked defaults unless the relay uses nonstandard ports. No address entry is needed.'), metadataPortLabel, workerPortLabel); advanced.append(advancedTitle, advancedBody);
	const applyAdvanced = () => {
		const metadata = relayMetadata.value || auto.metadata;
		const worker = relayUrl.value || auto.worker;
		if (metadata) relayMetadata.value = withPort(metadata, metadataPort.value);
		if (worker) relayUrl.value = withPort(worker, workerPort.value);
	};
	metadataPort.oninput = () => { applyAdvanced(); markDirty(); };
	workerPort.oninput = () => { applyAdvanced(); markDirty(); };
	const update = () => {
		urlLabel.hidden = select.value !== 'anotherServer';
		relayMetadataLabel.hidden = true; relayUrlLabel.hidden = true;
		advanced.hidden = select.value !== 'relay';
		if (select.value === 'relay' && !relayMetadata.value && auto.metadata) relayMetadata.value = auto.metadata;
	};
	select.onchange = () => { update(); markDirty(); };
	card.dataset.location = location;
	fields.insertBefore(choice, fields.firstChild); fields.append(advanced); update();
}

function showAppEdition() {
	const custom = $('#appEdition').value === 'personal';
	$('#appPackageLabel').hidden = !custom; $('#appPackage').required = custom;
	$('#appEditionHint').textContent = custom
		? 'Use your own signed phone and TV apps and your installation’s update feed. This does not change apps already installed.'
		: 'Official HomeLab apps ask for your server address. App updates come directly from the Tellybox publisher.';
}
$('#appEdition').onchange = () => { showAppEdition(); markDirty(); };
$('#integrations').addEventListener('input', markDirty);
$('#integrations').addEventListener('change', markDirty);
$('#optionalGroups').addEventListener('input', markDirty);
$('#optionalGroups').addEventListener('change', markDirty);
function renderService(spec,embedded=false) {
	const data = model.services[spec.id], card = el(embedded?'div':'details', '', embedded?'notification-custom':'service service-row'); card.dataset.service = spec.id;
	const heading = el('summary', '', 'service-row-heading'), title = el('span', '', 'service-row-title');
	title.append(el('strong', spec.name), el('span', spec.summary, 'service-row-description'));
	const state = el('span', '', 'service-state');
	const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	chevron.setAttribute('class', 'service-chevron'); chevron.setAttribute('viewBox', '0 0 24 24');
	chevron.setAttribute('aria-hidden', 'true'); chevron.setAttribute('focusable', 'false');
	const stroke = document.createElementNS('http://www.w3.org/2000/svg', 'path');
	stroke.setAttribute('d', 'm6 9 6 6 6-6'); chevron.append(stroke);
	const updateState = enabled => { state.textContent = enabled ? 'Enabled' : 'Off'; card.dataset.enabled = String(enabled); };
	updateState(data.enabled === true); heading.append(title, state, chevron); if(!embedded)card.append(heading);
	const body = el('div', '', 'service-row-body');
	const toggle = input('Enable ' + spec.name, data.enabled, 'boolean'); toggle.querySelector('input').dataset.enable = spec.id; if(!embedded)body.append(toggle);
	const badges = el('div', '', 'benefits'); spec.enables.forEach(x => badges.append(el('span', x))); body.append(badges);
	const details = el('details'); details.append(el('summary', 'What does it do?'), el('p', spec.description), el('h4', 'You’ll need'), el('p', spec.requires), el('h4', 'If you leave it off'), el('p', spec.without), el('p', spec.note));
	const link = el('a', 'Official setup guide ↗'); link.href = spec.docs; link.target = '_blank'; link.rel = 'noopener noreferrer'; details.append(link); body.append(details);
	const fields = el('div', '', 'fields'); fields.hidden = !embedded&&!data.enabled;
	if(spec.sameServerUrl && !spec.locations) {
		const location=input('Runs on this server',data.onThisServer,'boolean');
		const checkbox=location.querySelector('input');checkbox.dataset.onThisServer='true';
		card.dataset.manualUrl=data.manualUrl||(!data.onThisServer?data.url||'':'');
		checkbox.onchange=()=>{
			const address=card.querySelector('[data-key="url"]');
			const choice=locationChoice({onThisServer:!checkbox.checked,url:address.value,manualUrl:card.dataset.manualUrl},spec.sameServerUrl,checkbox.checked);
			address.value=choice.url;card.dataset.manualUrl=choice.manualUrl;markDirty();
		};
		fields.append(location);
	}
	for (const f of spec.fields) {
		const saved = f.type === 'secret' && data[f.key + 'Saved'];
		const hint=f.key==='url'&&spec.sameServerUrl?'Use the host-published address and port, or enter another server address.':f.hint;
		const label = input(f.label, data[f.key], f.type, saved ? 'Saved securely. Leave blank to keep it.' : hint, f.key);
		if (f.jsonFile) {
			const secret = label.querySelector('input'); secret.hidden = true;
			const file = el('input'); file.type = 'file'; file.accept = '.json,application/json'; file.setAttribute('form', 'configuration');
			file.onchange = async () => { try { if (file.files[0].size > 16000) throw Error('Choose the service-account JSON file.'); secret.value = JSON.stringify(JSON.parse(await file.files[0].text())); markDirty(); } catch (e) { file.value = ''; secret.value = ''; message(e.message); } }; label.append(file);
		}
		if (spec.id === 'telegram' && f.key === 'token' && saved) {
			const secret = label.querySelector('input'); secret.hidden = true;
			const replace = el('button', 'Replace token', 'quiet'); replace.type = 'button'; replace.setAttribute('form', 'configuration');
			replace.onclick = () => { secret.hidden = false; replace.hidden = true; secret.value = ''; secret.focus(); markDirty(); };
			label.append(replace);
		}
		fields.append(label);
	}
	if (spec.locations) applyDispatcharrLocation(card, spec, data, fields);
	const test = el('button', 'Test saved connection'); test.type = 'button'; const result = el('p', '', 'test-result'); result.setAttribute('role', 'status');
	if (spec.fields.length) fields.append(test, result);
	test.onclick = async () => { if (dirty) return message('Save your changes before testing.'); test.disabled = true; try { const r = await request('test/' + spec.id, {}); result.textContent = r.message; } catch (e) { result.textContent = e.message; } finally { test.disabled = false; } };
	if (spec.id === 'telegram') {
		test.textContent = 'Test connection';
		test.onclick = async () => {
			const tokenField = card.querySelector('[data-key="token"]');
			const provided = tokenField && !tokenField.hidden ? tokenField.value.trim() : '';
			test.disabled = true; result.textContent = 'Checking with Telegram...';
			try {
				const r = await request('telegram/test', provided ? { token: provided } : {});
				result.textContent = r.ok ? (r.message || 'Connection accepted.') : (r.error || 'Telegram did not accept this token.');
			} catch (e) { result.textContent = e.message; } finally { test.disabled = false; }
		};
	}
	toggle.querySelector('input').onchange = e => { fields.hidden = !e.target.checked; updateState(e.target.checked); markDirty(); };
	body.append(fields);
	if (spec.id === 'telegram') body.append(telegramReportControls(data));
	card.append(body); return card;
}
function showNotificationMode() {
	const mode=$('#notificationMode').value;$('#customNotifications').hidden=mode!=='custom';
	$('#notificationHint').textContent=mode==='standard'?'Uses the official HomeLab notification service. No Firebase account or keys are needed. Enable admin alerts in your approved HomeLab phone app.':mode==='custom'?'Uses your own Firebase project and saved app settings. Your private credentials stay on this server.':'Push notifications are off. Periodic background alerts remain available.';
}
$('#notificationMode').onchange=()=>{showNotificationMode();markDirty();};
async function load() {
	const data = await request('config'); model = data.config; specs = data.services; dirty = false;
	relayInfo = await request('relay').catch(() => ({}));
	relayMediaInfo = await request('relay-media').catch(() => ({}));
	const expanded = new Set([...document.querySelectorAll('.service-row[open]')].map(card => card.dataset.service));
	$('#signIn').hidden = true; $('#settings').hidden = false; $('#integrations').replaceChildren();
	const optional = $('#optionalGroups'); optional.querySelector(':scope > .integration-list')?.remove();
	$('#runtime').textContent = data.runtime.running ? `Media is running · settings revision ${data.runtime.appliedRevision}` : 'Media is stopped. Save and apply your configuration to start it.';
	$('#saveStatus').textContent = model.revision === data.runtime.appliedRevision ? 'Saved settings are applied.' : 'Saved settings are waiting to be applied.';
	$('#appEdition').value = model.apps?.edition || 'public'; $('#appPackage').value = model.apps?.packageName || ''; showAppEdition();
	const ordinary=specs.filter(s=>!['firebase','pushGateway'].includes(s.id));
	const groups = [...new Set(ordinary.map(s => s.group))];
	const sections = [
		{ destination: 'integrations', groups: ['Your media', 'Playback extras', 'Remote access'] },
		{ destination: 'optionalGroups', groups: ['Discovery & requests'] }
	];
	const known = new Set(sections.flatMap(section => section.groups));
	sections[0].groups.push(...groups.filter(group => !known.has(group)));
	for (const section of sections) {
		const list = el('div', '', 'integration-list');
		for (const group of section.groups) for (const spec of ordinary.filter(s => s.group === group)) {
			const card = renderService(spec); card.open = expanded.has(spec.id); list.append(card);
		}
		const host = $('#' + section.destination);
		// The optional group also holds the hand-written rows, so the generated
		// cards go above them inside the same grid.
		if (section.destination === 'optionalGroups') host.insertBefore(list, host.firstChild);
		else host.append(list);
	}
	$('#notificationMode').value=notificationMode(model.services);
	$('#customNotifications').replaceChildren(renderService(specs.find(s=>s.id==='firebase'),true));showNotificationMode();
	$('#networkFields').replaceChildren();
	const networkFields = { publicOrigin: ['Public HTTPS address', 'https://watch.example.com - optional'], localOrigin: ['Local playback address', 'The LAN address clients can reach, including port'], assetCdnOrigin: ['Public CSS and branding CDN', 'Optional HTTPS origin for public stylesheets and static branding. Leave blank to serve from this server.'], localNetworks: ['Trusted home networks', 'Comma-separated CIDRs, for example 192.168.10.0/24. These get login-free local access.'], localHosts: ['Local hostnames', 'Comma-separated IPs or hostnames used to open the local site'], trustedProxies: ['Trusted relay IPs', 'Exact private IPs only. Never trust every proxy.'], homeTrustedProxy: ['Home recognition proxy', 'Optional: an IP from the trusted relay list'], clientIpHeader: ['Relay client IP header', 'x-forwarded-for, x-real-ip or cf-connecting-ip'], homeIpEndpoint: ['Home public-IP check', 'Optional HTTPS endpoint returning your home public IP'] };
	for (const [key, [name, hint]] of Object.entries(networkFields)) $('#networkFields').append(input(name, Array.isArray(model.network[key]) ? model.network[key].join(', ') : model.network[key], 'text', hint, key));
	if(data.connection?.cidr) {
		const box=el('div'), allow=el('button','Allow local viewing from this connection');allow.type='button';
		box.append(el('p','Your connection reaches Tellybox from '+data.connection.address+'. This can help with Docker networking. It only affects the local viewing port; remote access still needs approval.'),allow);
		allow.onclick=()=>{
			const field=$('#networkFields [data-key="localNetworks"]'),networks=field.value.split(',').map(value=>value.trim()).filter(Boolean);
			if(!networks.includes(data.connection.cidr))networks.push(data.connection.cidr);
			field.value=networks.join(', ');markDirty();message('Added to home networks. Review, save and apply when ready.');
		};$('#networkFields').append(box);
	}
	$('#infrastructure').replaceChildren();
	for (const service of data.infrastructure) { const block = el('section'); block.append(el('h3', service.name), el('p', service.summary), el('p', service.requires), el('p', service.note)); $('#infrastructure').append(block); }
	void relayStatus(true).catch(e => { $('#relayStatus').textContent = e.message; });
	void showRelayHealth();
	void showRelayMedia().catch(e => { $('#relayMediaStatus').textContent = e.message; });
	void showHomeAssistant().catch(e => { $('#homeAssistantStatus').textContent = e.message; });
	void loadQbittorrent();
	void loadAgent().catch(e => { $('#agentStatus').textContent = e.message; });
	if (location.hash === '#relayPanel') $('#relayPanel').scrollIntoView({ block: 'start' });
	if (location.hash === '#homeAssistantPanel') $('#homeAssistantPanel').scrollIntoView({ block: 'start' });
}
function qbittorrentBody() {
	const form = $('#qbittorrentForm'), data = Object.fromEntries(new FormData(form));
	return {
		url: String(data.url || '').trim(),
		username: String(data.username || '').trim(),
		password: typeof data.password === 'string' ? data.password : '',
		enabled: form.elements.enabled.checked,
		pollSeconds: Number(data.pollSeconds),
		stalledMinutes: Number(data.stalledMinutes)
	};
}
function showQbittorrent(data) {
	const form = $('#qbittorrentForm');
	form.elements.url.value = data.url || '';
	form.elements.username.value = data.username || '';
	form.elements.password.value = '';
	form.elements.pollSeconds.value = String(data.pollSeconds || 20);
	form.elements.stalledMinutes.value = String(data.stalledMinutes || 30);
	form.elements.enabled.checked = data.enabled === true;
	const badge = !data.configured ? ['Not configured', false] : data.enabled ? ['Enabled', true] : ['Disabled', false];
	$('#qbittorrentState').textContent = badge[0]; $('#qbittorrentPanel').dataset.enabled = String(badge[1]);
	const state = !data.configured ? 'Not configured.' : data.enabled ? 'Monitoring is on.' : 'Saved, but monitoring is off.';
	const detail = data.configured
		? 'Saved connection details are read by Tellybox immediately; no media restart is needed.'
		: 'Add the WebUI address, username and password, then save. Leave monitoring off until the connection test succeeds.';
	$('#qbittorrentStatus').replaceChildren(el('strong', state, 'relay-state'), el('p', detail));
}
async function loadQbittorrent() {
	try { showQbittorrent(await request('qbittorrent')); }
	catch (e) { $('#qbittorrentStatus').textContent = e.message; }
}
$('#qbittorrentForm').onsubmit = async event => {
	event.preventDefault();
	const messageNode = $('#qbittorrentMessage');
	messageNode.textContent = '';
	try {
		const data = await request('qbittorrent', qbittorrentBody());
		showQbittorrent(data);
		messageNode.textContent = data.enabled ? 'Saved. Monitoring is on.' : 'Saved. Monitoring is off, so no request will be made.';
	} catch (e) { messageNode.textContent = e.message; }
};
$('#qbittorrentTest').onclick = async () => {
	const button = $('#qbittorrentTest'), messageNode = $('#qbittorrentMessage');
	button.disabled = true; messageNode.textContent = 'Testing the saved connection...';
	try {
		const result = await request('qbittorrent/test', qbittorrentBody());
		messageNode.textContent = result.message;
	} catch (e) { messageNode.textContent = e.message; }
	finally { button.disabled = false; }
};
$('#qbittorrentRemove').onclick = async () => {
	if (!confirm('Remove the saved qBittorrent connection? Monitoring stops and the saved sign-in is deleted. No torrent or file is changed.')) return;
	const messageNode = $('#qbittorrentMessage');
	try {
		showQbittorrent(await request('qbittorrent/disconnect', {}));
		messageNode.textContent = 'Saved connection removed. No qBittorrent request will be made.';
	} catch (e) { messageNode.textContent = e.message; }
};
function modelLabel(value) {
	const model = String(value || 'deepseek/deepseek-flash');
	if (model.includes('deepseek-v4-pro')) return 'DeepSeek V4 Pro';
	if (model.includes('deepseek')) return 'DeepSeek Flash';
	if (model.includes('qwen')) return 'Qwen4 Max';
	if (model.includes('ollama')) return 'Ollama';
	return model;
}
function showAgent(data) {
	$('#agentEnabled').checked = data.enabled === true;
	$('#agentModel').textContent = data.model || 'deepseek/deepseek-flash';
	$('#agentDescription').textContent = 'Optional OpenCode assistant · ' + modelLabel(data.model);
	$('#agentRuntime').textContent = data.available ? 'reachable' : 'not reachable';
	$('#agentKey').textContent = data.keyConfigured === true ? 'configured' : data.keyConfigured === false ? 'missing' : 'unknown';
	const badge = data.killSwitch ? ['Kill switch', false] : data.enabled ? ['Enabled', true] : ['Disabled', false];
	$('#agentState').textContent = badge[0]; $('#agentPanel').dataset.enabled = String(badge[1]);
	$('#agentStatus').textContent = data.gateway === false
		? 'The main Tellybox gateway is not running. Start the new server before changing the assistant.'
		: data.killSwitch ? 'Disabled by the kill switch.'
			: data.enabled
				? (data.available ? 'The assistant is enabled and the runtime is reachable.' : 'The assistant is enabled, but the runtime is not reachable.')
				: 'The assistant is off. No model calls are made.';
}
async function loadAgent() {
	try { showAgent(await request('agent')); }
	catch (e) { $('#agentStatus').textContent = e.message; }
}
$('#agentSave').onclick = async () => {
	const messageNode = $('#agentMessage');
	messageNode.textContent = 'Saving...';
	try { showAgent(await request('agent', { enabled: $('#agentEnabled').checked })); messageNode.textContent = 'Saved.'; }
	catch (e) { messageNode.textContent = e.message; }
};
$('#agentTest').onclick = async () => {
	const messageNode = $('#agentMessage');
	messageNode.textContent = 'Testing...';
	try { showAgent(await request('agent', { action: 'test' })); messageNode.textContent = 'Test complete.'; }
	catch (e) { messageNode.textContent = e.message; }
};
function collect() {
	const value = structuredClone(model);
	value.apps = { edition: $('#appEdition').value, packageName: $('#appEdition').value === 'personal' ? $('#appPackage').value.trim() : '' };
	value.services=withNotificationMode(value.services,$('#notificationMode').value);
	for (const spec of specs) {
		if(spec.id==='pushGateway')continue;
		const card = document.querySelector(`[data-service="${spec.id}"]`), service = value.services[spec.id]; if(spec.id!=='firebase')service.enabled = card.querySelector('[data-enable]').checked;
		for (const field of spec.fields) { const control = card.querySelector(`[data-key="${field.key}"]`); service[field.key] = field.type === 'boolean' ? control.checked : control.value; }
		if (spec.id === 'telegram') {
			const report = key => card.querySelector(`[data-report="${key}"]`);
			service.reports = {
				enabled: report('enabled')?.checked === true,
				frequency: report('frequency')?.value || 'daily',
				onFailure: report('onFailure')?.checked === true,
				expiryWarnings: report('expiryWarnings')?.checked === true,
				quietHours: { start: report('quietStart')?.value.trim() || null, end: report('quietEnd')?.value.trim() || null }
			};
		}
		if(spec.sameServerUrl&&!spec.locations){service.onThisServer=card.querySelector('[data-on-this-server]').checked;service.manualUrl=service.onThisServer?card.dataset.manualUrl:service.url;}
		if(spec.locations){
			const select=card.querySelector('[data-location="'+spec.id+'"]'),location=select?.value||dispatcharrLocation(service);
			const auto=relayAutoAddresses();
			service.location=location;service.onThisServer=location==='onThisServer';
			if(location==='anotherServer')service.url=card.querySelector('[data-key="url"]').value.trim();
			else if(location==='relay'){
				const metadata=card.querySelector('[data-key="relayMetadataUrl"]').value.trim()||auto.metadata;
				const worker=card.querySelector('[data-key="relayUrl"]').value.trim()||auto.worker;
				service.relayMetadataUrl=metadata;service.relayUrl=worker;service.url=metadata;
			}
		}	}
	for (const control of $('#networkFields').querySelectorAll('input')) { const key = control.dataset.key; value.network[key] = Array.isArray(model.network[key]) ? control.value.split(',').map(v => v.trim()).filter(Boolean) : control.value.trim(); }
	return value;
}
$('#loginForm').onsubmit = async event => { event.preventDefault(); try { await request('login', { password: $('#password').value, bootstrap: $('#bootstrap').value }); $('#password').value = ''; $('#bootstrap').value = ''; message(''); await load(); } catch (e) { message(e.message); } };
$('#configuration').oninput = markDirty;
$('#configuration').onsubmit = async event => { event.preventDefault(); try { await request('config', collect()); await load(); message('Saved. Apply when you’re ready to restart media.'); } catch (e) { message(e.message); } };
$('#apply').onclick = async () => { if (dirty) return message('Save your changes first.'); if (!confirm('Apply the saved settings and restart media? Anyone watching will be disconnected.')) return; $('#apply').disabled = true; try { await request('apply', { revision: model.revision }); await load(); message('Settings applied. Media is ready.'); } catch (e) { message(e.message); } finally { $('#apply').disabled = false; } };
$('#logout').onclick = async () => { await request('logout', {}); location.reload(); };
let relayTimer;
async function showRelayHealth() {
	const box = $('#relayHealth'), button = $('#relayHealthCheck'); button.disabled = true;
	box.replaceChildren(el('p', 'Checking remote access...'));
	try {
		const health = await request('relay/health');
		const labels = { operational: 'Operational', unavailable: 'Unable to reach your relay', 'different-server': 'Address points to a different server', 'not-configured': 'Remote access is not configured' };
		const state = el('strong', labels[health.state] || 'Status unavailable', 'relay-state'); state.dataset.state = health.state;
		box.replaceChildren(state);
		if (health.origin) {
			const address = el('a', health.origin); address.href = health.origin; address.target = '_blank'; address.rel = 'noopener noreferrer'; box.append(address);
			const details = el('details'); details.append(el('summary', 'Connection details'));
			const list = el('dl');
			list.append(el('dt', 'Public viewing address'), el('dd', health.origin), el('dt', 'Trusted proxy addresses'), el('dd', health.proxies.join(', ') || 'None configured'));
			if (health.checkedAt) list.append(el('dt', 'Last checked'), el('dd', new Date(health.checkedAt).toLocaleString()));
			details.append(list); box.append(details);
			if (health.state === 'operational') box.append(el('p', 'Your HTTPS address reaches this Tellybox server.'));
			else box.append(el('p', 'Check the public address and relay connection, then refresh.'));
		}
	} catch (e) { box.replaceChildren(el('p', 'Relay status is unavailable. Try refreshing.')); }
	finally { button.disabled = false; }
}
$('#relayHealthCheck').onclick = showRelayHealth;
function showHomeAssistantToken(result) {
	$('#homeAssistantToken').value = result.token;
	$('#homeAssistantTokenBox').hidden = false;
	$('#homeAssistantToken').focus();
	$('#homeAssistantToken').select();
}
async function showHomeAssistant({ tokenCreated = false } = {}) {
	const state = await request('home-assistant'), created = state.createdAt ? new Date(state.createdAt).toLocaleString() : '';
	const badge = !state.configured ? ['Not set up', false] : tokenCreated ? ['Token created', true] : ['Connected', true];
	$('#homeAssistantState').textContent = badge[0]; $('#homeAssistantPanel').dataset.enabled = String(badge[1]);
	$('#homeAssistantStatus').textContent = state.configured
		? `Token created ${created}${state.rotatedAt ? ` · last rotated ${new Date(state.rotatedAt).toLocaleString()}` : ''}.`
		: 'Not connected. Create a token, then add the Tellybox integration in Home Assistant.';
	$('#homeAssistantCreate').hidden = state.configured;
	$('#homeAssistantRotate').hidden = !state.configured;
	$('#homeAssistantRevoke').hidden = !state.configured;
	if (!state.configured) $('#homeAssistantTokenBox').hidden = true;
	return state;
}
$('#homeAssistantCreate').onclick = async () => {
	try {
		const result = await request('home-assistant', { action: 'create' });
		showHomeAssistantToken(result);
		$('#homeAssistantMessage').textContent = 'Token created. Copy it now; it is not shown again.';
		await showHomeAssistant({ tokenCreated: true });
	} catch (e) { $('#homeAssistantMessage').textContent = e.message; }
};
$('#homeAssistantRotate').onclick = async () => {
	if (!confirm('Rotate the Home Assistant token? The existing token stops working immediately.')) return;
	try {
		const result = await request('home-assistant', { action: 'rotate' });
		showHomeAssistantToken(result);
		$('#homeAssistantMessage').textContent = 'Token rotated. Update Home Assistant with the new token.';
		await showHomeAssistant({ tokenCreated: true });
	} catch (e) { $('#homeAssistantMessage').textContent = e.message; }
};
$('#homeAssistantRevoke').onclick = async () => {
	if (!confirm('Revoke the Home Assistant token? The integration stops reading statistics immediately.')) return;
	try {
		await request('home-assistant', { action: 'revoke' });
		$('#homeAssistantTokenBox').hidden = true;
		$('#homeAssistantMessage').textContent = 'Token revoked.';
		await showHomeAssistant();
	} catch (e) { $('#homeAssistantMessage').textContent = e.message; }
};
$('#homeAssistantCopy').onclick = async () => {
	const field = $('#homeAssistantToken');
	try {
		if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(field.value);
		else { field.select(); document.execCommand('copy'); }
		$('#homeAssistantMessage').textContent = 'Token copied.';
	} catch { field.select(); $('#homeAssistantMessage').textContent = 'Select the token and copy it manually.'; }
};
async function relayStatus(fill = false) {
	clearTimeout(relayTimer);
	const state = await request('relay'), c = state.connection, job = state.job;
	if (fill && c) for (const key of ['sshHost','sshPort','sshUser','hostname','homeTailscaleIp']) $('#relayForm').elements[key].value = c[key];
	$('#relaySaved').textContent = c ? ' Connection saved · credentials hidden' : '';
	$('#relayCheck').disabled = !c || job?.status === 'running';
	$('#relayPrepareWorker').disabled = !c || job?.status === 'running';
	$('#relayPlan').disabled = !c || job?.status === 'running';
	$('#relayInstall').disabled = !state.checked || job?.status === 'running';
	$('#relayStatus').textContent = job ? `${job.action === 'check' ? 'Connection check' : job.action === 'prepare-worker' ? 'Private worker preflight' : 'Relay setup'} · ${job.status.replaceAll('-', ' ')}` : state.workerPreflight ? (state.workerPreflight.ready ? 'Private worker connectivity is prepared and dormant. No endpoint was opened.' : 'Private worker connectivity needs attention: ' + Object.entries(state.workerPreflight.checks || {}).filter(([, value]) => !value).map(([key]) => key.replaceAll(/([A-Z])/g, ' $1').toLowerCase()).join(', ') + '. A Tailscale account may need to approve the relay node or allow main-to-relay traffic; no ACL was changed.') : 'No remote changes made.';
	$('#relayOutput').hidden = !job?.output; $('#relayOutput').textContent = job?.output || '';
	if (job?.status === 'running') relayTimer = setTimeout(() => relayStatus().catch(e => message(e.message)), 2000);
}
$('#relayForm').onsubmit = async event => {
	event.preventDefault();
	try {
		const value = Object.fromEntries(new FormData(event.target)), file = $('#relayKey').files[0];
		if (file && file.size > 16000) throw Error('Choose a private SSH key file under 16 KB.');
		value.privateKey = file ? await file.text() : '';
		await request('relay', value); $('#relayKey').value = ''; event.target.elements.knownHosts.value = '';
		$('#relayReview').hidden = true; await relayStatus(); message('Relay connection saved. Check it before starting setup.');
	} catch (e) { message(e.message); }
};
$('#relayCheck').onclick = async () => { try { await request('relay/run', { action: 'check' }); await relayStatus(); } catch (e) { message(e.message); } };
$('#relayPrepareWorker').onclick = async () => { try { await request('relay/run', { action: 'prepare-worker' }); await relayStatus(); } catch (e) { message(e.message); } };
$('#relayPlan').onclick = async () => {
	try {
		const p = await request('relay/plan'), output = $('#relayPlanText'); output.replaceChildren(el('p', `${p.target} → ${p.hostname} → ${p.upstream}`));
		const steps = el('ol'); p.steps.forEach(step => steps.append(el('li', step))); output.append(steps, el('h4', 'You’ll finish'));
		const manual = el('ul'); p.manual.forEach(step => manual.append(el('li', step))); output.append(manual);
		$('#relayConfirm').placeholder = p.hostname; $('#relayConfirm').value = ''; $('#relayReview').hidden = false;
	} catch (e) { message(e.message); }
};
$('#relayInstall').onclick = async () => {
	try { await request('relay/run', { action: 'install', confirmation: $('#relayConfirm').value.trim() }); await relayStatus(); }
	catch (e) { message(e.message); }
};
async function showRelayMedia() {
	const state = await request('relay-media'); relayMediaInfo = state;
	const worker = state.worker, approved = state.approved;
	$('#relayMediaStatus').replaceChildren(el('strong', approved ? 'Worker approved' : worker?.state === 'pending' ? 'Worker awaiting approval' : 'No relay worker registered', 'relay-state'));
	const lines = [];
	if (worker) {
		lines.push('ID: ' + worker.workerId);
		lines.push('Key fingerprint: ' + worker.fingerprint.slice(0, 16) + '…');
		lines.push('Version: ' + worker.version);
		lines.push(worker.lastSeen ? 'Last report: ' + new Date(worker.lastSeen).toLocaleString() : 'No report yet');
		if (worker.selfTest) lines.push('Worker self-test: ' + (worker.selfTest.ok ? 'passed' : 'failed'));
	}
	for (const line of lines) $('#relayMediaStatus').append(el('p', line));
	$('#relayMediaApprove').hidden = !worker || worker.state !== 'pending';
	$('#relayMediaRevoke').hidden = !worker || worker.state === 'revoked';
	$('#relayMediaEnrol').hidden = Boolean(worker && worker.state === 'approved');
	if (state.enrolment?.pending) $('#relayMediaStatus').append(el('p', 'One-time enrolment is waiting to be used until ' + new Date(state.enrolment.expires).toLocaleString() + '.'));
}
$('#relayMediaEnrol').onclick = async () => {
	try {
		const result = await request('relay-media/enrolment', {});
		$('#relayMediaToken').hidden = false; $('#relayMediaToken').textContent = result.token;
		$('#relayMediaMessage').textContent = 'Copy this token into the worker enrolment helper now. It is shown once and expires ' + new Date(result.expires).toLocaleString() + '.';
		await showRelayMedia();
	} catch (e) { $('#relayMediaMessage').textContent = e.message; }
};
$('#relayMediaApprove').onclick = async () => {
	try { const worker = relayMediaInfo.worker; await request('relay-media/approve', { workerId: worker.workerId }); $('#relayMediaMessage').textContent = 'Worker approved. On relay is now selectable for Dispatcharr.'; await showRelayMedia(); await load(); }
	catch (e) { $('#relayMediaMessage').textContent = e.message; }
};
$('#relayMediaRevoke').onclick = async () => {
	if (!confirm('Revoke the relay worker? New relay sessions stop and cannot start until a new worker is approved.')) return;
	try { const worker = relayMediaInfo.worker; await request('relay-media/revoke', { workerId: worker.workerId }); $('#relayMediaMessage').textContent = 'Worker revoked.'; await showRelayMedia(); }
	catch (e) { $('#relayMediaMessage').textContent = e.message; }
};
$('#relayMediaDeploy').onclick = async () => {
	try {
		const worker = document.querySelector('[data-service="dispatcharr"] [data-key="relayUrl"]')?.value || 'http://host.containers.internal:9191';
		const result = await request('relay-media/deployment', { workerId: 'relay-worker', tailscaleIp: relayInfo?.connection?.relayTailscaleIp || '',
			mediaPort: 18086, controlPort: 18087, mainHeartbeatUrl: 'http://' + (relayInfo?.connection?.homeTailscaleIp || '100.64.0.2') + ':8083/internal/worker/heartbeat',
			upstreamUrl: worker, image: 'localhost/tellybox-relay-worker:0.26.8' });
		$('#relayMediaToken').hidden = false;
		$('#relayMediaToken').textContent = result.setup + '\n# Podman systemd unit\n' + result.unit + '\n# Private worker control exposure\n' + result.controlActivationScript + '\n# Private main control exposure\n' + result.mainControlScript + '\n# Scoped Caddy block\n' + result.caddy + '\n# Scoped Caddy apply with backup and rollback\n' + result.caddyScript;
		$('#relayMediaMessage').textContent = 'Review these scripts before running anything. Nothing was installed or changed.';
	} catch (e) { $('#relayMediaMessage').textContent = e.message; }
};

window.addEventListener('beforeunload', event => { if (dirty) event.preventDefault(); });
try { const status = await request('status'); $('#bootstrapLabel').hidden = status.claimed; $('#loginTitle').textContent = status.claimed ? 'Open installation settings' : 'Claim this installation'; await load(); } catch (e) { if (!e.message.includes('Sign in')) message(e.message); }
