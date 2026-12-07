/* Release 146 maintenance warning: the player-side contract. The real-browser
 * behaviour is covered by maintenance-browser-146.mjs; this pins the wiring so
 * a later refactor cannot quietly drop the poll, the scope check, Dismiss or
 * the no-autoplay guarantee. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function block(name) {
	const start = source.indexOf(`function ${name}(`);
	assert.ok(start >= 0, `function ${name} exists`);
	const open = source.indexOf('{', start);
	let depth = 0;
	for (let index = open; index < source.length; index += 1) {
		if (source[index] === '{') depth += 1;
		else if (source[index] === '}') {
			depth -= 1;
			if (depth === 0) return source.slice(start, index + 1);
		}
	}
	throw new Error(`unclosed ${name}`);
}

test('the player polls the public status every 15 seconds while open', () => {
	assert.match(source, /const MAINTENANCE_POLL_MS = 15000;/);
	const refresh = block('refreshMaintenance');
	assert.match(refresh, /fetch\('\/api\/maintenance'/);
	assert.match(refresh, /cache: 'no-store'/);
	const start = block('startMaintenanceWatch');
	assert.match(start, /refreshMaintenance\(\)/);
	assert.match(start, /setInterval\([^,]+, MAINTENANCE_POLL_MS\)/);
	const stop = block('stopMaintenanceWatch');
	assert.match(stop, /clearInterval\(maintenanceTimer\)/);
	assert.match(source, /player\.addEventListener\('close', stopMaintenanceWatch\)/);
	assert.match(source, /if \(freshOpen\) \{ player\.showModal\(\); loadCastSecureLink\(\); startMaintenanceWatch\(\); \}/);
});

test('boot reads the status once auth has decided the viewer scope', () => {
	const init = block('init');
	const accessAt = init.indexOf('const access = await bootAuthAndFeed();');
	const refreshAt = init.indexOf('void refreshMaintenance();');
	assert.ok(accessAt >= 0 && refreshAt > accessAt, 'the boot read happens after auth');
	assert.doesNotMatch(init, /fetch\('\/api\/maintenance'/, 'no pre-auth duplicate read');
});

test('scope is respected: remote-only warns remote viewers, never home', () => {
	const covers = block('maintenanceCoversViewer');
	assert.match(covers, /state\.scope === 'both'/);
	assert.match(covers, /state\.scope === 'local' \? viewerAtHome\(\) : !viewerAtHome\(\)/);
	const atHome = block('viewerAtHome');
	assert.match(atHome, /routing\.home === true \|\| routing\.direct === true/);
	const apply = block('applyMaintenance');
	assert.match(apply, /if \(!maintenanceCoversViewer\(next\)\)/);
});

test('the warning is a dismissible in-player card with the required copy', () => {
	const copy = block('maintenanceWarningText');
	assert.match(copy, /Maintenance in \$\{maintenanceMinuteText/);
	assert.match(copy, /Playback will stop\./);
	const notice = block('renderMaintenanceNotice');
	assert.match(notice, /maintenance-warning/);
	assert.match(notice, /'Dismiss'/);
	assert.match(notice, /maintenanceDismissedStartsAt = maintenanceStartsAt\(maintenanceState\)/);
	assert.match(notice, /maintenanceDismissedStartsAt === maintenanceStartsAt\(state\)/);
});

test('activation saves resume, stops playback and cannot auto-reopen', () => {
	const stop = block('stopForMaintenance');
	assert.match(stop, /saveProgress\(\)/);
	assert.match(stop, /clearNextTimer\(\)/);
	assert.match(stop, /hideNextCard\(\)/);
	assert.match(stop, /teardownPlayer\(\)/);
	assert.match(stop, /showMaintenanceScreen\(text\)/);
	assert.doesNotMatch(stop, /startPlayback/, 'activation never starts another stream');
	const apply = block('applyMaintenance');
	assert.ok(apply.indexOf('if (player.open || state.session || casting.active)') < apply.indexOf('if (maintenanceHandledStartsAt === startsAt) return;'),
		'new playback is stopped even when the window was already active at boot');
	assert.match(apply, /if \(player\.open \|\| state\.session \|\| casting\.active\)/);
	assert.match(apply, /stopForMaintenance\(next\.message\)/);
	// Only one stop per window, so a repeated poll cannot reopen the screen.
	assert.match(apply, /if \(maintenanceHandledStartsAt === startsAt\) return;/);
});

test('a late home re-render cannot wipe the maintenance screen', () => {
	const hide = block('hideBootOverlay');
	assert.match(hide, /if \(maintenanceScreenActive\) return;/);
	const show = block('showMaintenanceScreen');
	assert.match(show, /maintenanceScreenActive = true;/);
});

test('the warning card is styled next to the existing maintenance banner', () => {
	const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
	assert.match(css, /\.maintenance-warning\{[^}]*background:#3a2f14/);
	assert.match(css, /\.maintenance-warning button\{/);
});
