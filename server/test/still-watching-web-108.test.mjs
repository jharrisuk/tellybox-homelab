import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const preferences = readFileSync(new URL('../public/preferences.html', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8');
const settingsModule = readFileSync(new URL('../public/still-watching-choice.js', import.meta.url), 'utf8');

const App_APPLY_START = app.indexOf('function applyStillWatchingSetting(');
assert.notEqual(App_APPLY_START, -1, 'applyStillWatchingSetting exists');

function functionBody(name) {
	const start = app.indexOf('function ' + name + '(');
	assert.notEqual(start, -1, name + ' exists');
	const end = app.indexOf('\nfunction ', start + 10);
	return app.slice(start, end === -1 ? app.length : end);
}

test('the player loads the shared monitor before app.js', () => {
	const still = html.indexOf('<script src="/still-watching.js"');
	const player = html.indexOf('<script src="/app.js');
	assert.notEqual(still, -1, 'still-watching.js is loaded');
	assert.notEqual(player, -1, 'app.js is loaded');
	assert.ok(still < player, 'still-watching.js must load before app.js');
});

test('the prompt uses player classes and an accessible alertdialog with both actions', () => {
	assert.match(html, /id="stillWatching"[^>]*class="viewing-blocked"[^>]*role="alertdialog"/);
	assert.match(html, /aria-labelledby="stillWatchingTitle"/);
	assert.match(html, /aria-describedby="stillWatchingDetail"/);
	assert.match(html, /id="stillWatchingTitle">Still watching\?</);
	assert.match(html, /id="stillWatchingDetail">Playback will stop in <span id="stillWatchingSeconds"[^>]*>60<\/span> seconds unless you choose Keep watching\./);
	assert.match(html, /class="button primary" id="stillWatchingKeep"/);
	assert.match(html, /class="button secondary" id="stillWatchingStop"/);
	assert.match(html, /id="stillWatchingKeep">Keep watching</);
	assert.match(html, /id="stillWatchingStop">Stop watching</);
	assert.doesNotMatch(html, /unless you choose Keep watching\u2026/, 'the copy uses three dots, not an ellipsis');
});

test('the Watching settings surfaces offer Off, 2, 3 and 4 hours with three hours as the default', () => {
	for (const [name, page] of [['preferences', preferences], ['settings', settings]]) {
		assert.match(page, /<select id="stillWatchingThreshold" data-still-watching aria-describedby="stillWatchingThresholdState">/, name + ' has the select');
		assert.match(page, /<option value="off">Off<\/option>/, name + ' offers Off');
		assert.match(page, /<option value="2h">2 hours<\/option>/, name + ' offers 2 hours');
		assert.match(page, /<option value="3h" selected>3 hours<\/option>/, name + ' offers 3 hours as the markup default');
		assert.match(page, /<option value="4h">4 hours<\/option>/, name + ' offers 4 hours');
		assert.match(page, /<strong>Ask if still watching<\/strong>/, name + ' labels the row');
		assert.match(page, /data-still-watching-state>Default: 3 hours of healthy playback\./, name + ' states the default');
		assert.match(page, /<script src="\/still-watching-choice.js" defer><\/script>/, name + ' loads the settings module');
	}
	// The select's markup default is the 3 hours option, not Off, so the first paint
	// already shows the real default. The deferred still-watching-choice.js then
	// replaces it with the saved choice; a saved non-default (Off, 2 or 4 hours)
	// briefly shows 3 hours until that deferred script runs. Off stays first in
	// the list because the order is Off, 2, 3, 4 hours.
	const optionOrder = preferences.slice(preferences.indexOf('<select id="stillWatchingThreshold"'));
	assert.ok(optionOrder.indexOf('value="off"') < optionOrder.indexOf('value="2h"'));
	assert.ok(optionOrder.indexOf('value="2h"') < optionOrder.indexOf('value="3h"'));
	assert.ok(optionOrder.indexOf('value="3h"') < optionOrder.indexOf('value="4h"'));
});

test('the settings module is browser-local and never calls a server API', () => {
	assert.match(settingsModule, /const STORAGE_KEY = 'tellybox-still-watching'/);
	assert.match(settingsModule, /const DEFAULT_CHOICE = '3h'/);
	assert.match(settingsModule, /localStorage\.setItem\(STORAGE_KEY, choice\)/);
	assert.match(settingsModule, /localStorage\.getItem\(STORAGE_KEY\)/);
	assert.doesNotMatch(settingsModule, /fetch\(/, 'the choice is not synced to the server');
	assert.doesNotMatch(settingsModule, /\/api\//, 'the choice is not synced to the server');
});

test('a monitor is created per playback session with the live flag deciding resume', () => {
	const begin = functionBody('beginStillWatchingSession');
	assert.match(app, /let stillWatching = null/);
	assert.match(functionBody('createStillWatchingSession'), /TellyboxStillWatching\.create\(\{ resumeApplies: resumeApplies === true, thresholdMs \}\)/);
	assert.match(begin, /stillWatching\.setResumeApplies\(resumeApplies\)/);
	assert.match(begin, /stillWatching\.transition\(playbackClock\(\)\)/);
	assert.match(app, /async function startPlayback\(item, position = 0, keepSettings = false, options = \{\}\)/);
	assert.match(app, /beginStillWatchingSession\(playback\.live !== true, options\.automatic === true\)/);
	assert.match(app, /startPlayback\(next, getProgress\(next\.Id\), true, \{ automatic: true \}\)/);
	assert.match(app, /stillWatching = null;/, 'the session monitor is cleared when the player tears down');
});

test('the monitor uses the saved per-browser threshold and Off skips it entirely', () => {
	assert.match(app, /const STILL_WATCHING_SETTING = 'tellybox-still-watching'/);
	const threshold = functionBody('stillWatchingThreshold');
	assert.match(threshold, /localStorage\.getItem\(STILL_WATCHING_SETTING\)/);
	assert.match(threshold, /api\.thresholdFor\(choice\)/);
	const create = functionBody('createStillWatchingSession');
	assert.match(create, /const thresholdMs = stillWatchingThreshold\(\)/);
	assert.match(create, /if \(thresholdMs === null\) \{ stillWatching = null; return null; \}/);
	assert.match(create, /create\(\{ resumeApplies: resumeApplies === true, thresholdMs \}\)/);
	assert.match(functionBody('beginStillWatchingSession'), /if \(stillWatching && stillWatchingThreshold\(\) === null\) stillWatching = null/);
	// The default lives in the shared module, so app.js and the settings page agree.
	assert.match(app, /3 \* 60 \* 60 \* 1000/);
});

test('a cross-tab choice change drops, recreates or re-arms the monitor safely', () => {
	assert.match(app, /if \(event\.key === STILL_WATCHING_SETTING\) applyStillWatchingSetting\(\)/);
	const sync = app.slice(App_APPLY_START, app.indexOf('\nwindow.addEventListener', App_APPLY_START));
	assert.match(sync, /const thresholdMs = stillWatchingThreshold\(\)/);
	assert.match(sync, /if \(thresholdMs === null\) \{\n\t\tif \(stillWatching\) \{ stillWatching = null; hideStillWatching\(\); \}/);
	assert.match(sync, /if \(!stillWatching\) \{\n\t\tif \(player\.open && state\.playing && !viewingBlocked\) beginStillWatchingSession\(state\.live !== true, false\);/);
	assert.match(sync, /stillWatching\.thresholdMs = thresholdMs/);
	assert.match(sync, /if \(stillWatching\.state === 'watching' && stillWatching\.elapsedMs >= thresholdMs\) stillWatching\.reset\(playbackClock\(\)\)/);
	// Recreating goes through the normal session path, so the fresh monitor
	// starts at zero elapsed instead of inheriting time banked while Off.
	assert.doesNotMatch(sync, /elapsedMs =/);
});

test('the update uses the monotonic clock and excludes unhealthy or invisible playback', () => {
	const update = functionBody('updateStillWatching');
	assert.match(app, /const playbackClock = \(\) => .*performance\.now/);
	assert.match(update, /stillWatching\.update\(playbackClock\(\), playing, buffering, video\.seeking, visible, canPrompt\)/);
	assert.match(update, /const visible = !document\.hidden && !pip/);
	assert.match(update, /const playing = !casting\.active && !video\.paused && !video\.ended && video\.readyState >= 3/);
	assert.match(update, /const buffering = !pip && !video\.paused && !video\.seeking && !video\.ended && video\.readyState < 3/);
	assert.match(update, /blockingModalOpen\(\)/);
	assert.match(update, /playbackWarning && playbackWarning\.isShown\(\)/);
	assert.match(update, /upNext && upNext\.hidden/);
});

test('only deliberate input resets the accumulator', () => {
	const update = functionBody('updateStillWatching');
	assert.doesNotMatch(update, /\.reset\(/);
	assert.doesNotMatch(update, /\.keepWatching\(/);
	assert.match(app, /setInterval\(updatePlaybackTrouble, 1000\)/);
	assert.match(functionBody('updatePlaybackTrouble'), /updateStillWatching\(\)/);
	assert.match(app, /for \(const type of \['keydown', 'pointerdown', 'touchstart', 'wheel', 'click'\]\) document\.addEventListener\(type, deliberatePlaybackInput, true\)/);
	assert.match(app, /document\.addEventListener\('change', deliberatePlaybackInput, true\)/);
	const deliberate = functionBody('deliberatePlaybackInput');
	assert.match(deliberate, /stillWatching\.reset\(playbackClock\(\)\)/);
	assert.doesNotMatch(functionBody('updatePlaybackTrouble'), /stillWatching\.reset/);
});

test('automatic next keeps the session; a manual retry starts a fresh one', () => {
	assert.match(app, /startPlayback\(next, getProgress\(next\.Id\), true, \{ automatic: true \}\)/);
	assert.match(app, /beginStillWatchingSession\(playback\.live !== true, options\.automatic === true\)/);
	// The transition path is the only automatic reuse. The ordinary call path
	// creates a new monitor, which is what a deliberate retry or quality change does.
	assert.match(functionBody('beginStillWatchingSession'), /if \(automatic && stillWatching\)[\s\S]{0,220}return stillWatching;\n\t\}\n\treturn createStillWatchingSession/);
});

test('keep, stop, timeout and Back/Escape all leave through the normal player path', () => {
	assert.match(app, /function keepWatchingFromPrompt\(\)[\s\S]{0,160}stillWatching\.keepWatching\(playbackClock\(\)\)/);
	assert.match(app, /function stopFromStillWatching\(\)[\s\S]{0,220}saveProgress\(\);[\s\S]{0,80}closePlayer\(\)/);
	assert.match(functionBody('updateStillWatching'), /if \(result\.stop\)[\s\S]{0,320}saveProgress\(\);[\s\S]{0,80}closePlayer\(\)/);
	assert.match(app, /onPopState[\s\S]{0,520}stillWatchingPromptOpen\(\)[\s\S]{0,260}history\.pushState[\s\S]{0,160}keepWatchingFromPrompt\(\)/);
	assert.match(app, /player\.addEventListener\('cancel'[\s\S]{0,260}stillWatchingPromptOpen\(\)[\s\S]{0,100}keepWatchingFromPrompt\(\)/);
	assert.match(functionBody('deliberatePlaybackInput'), /\['Escape', 'Backspace', 'GoBack', 'BrowserBack'\]/);
});
