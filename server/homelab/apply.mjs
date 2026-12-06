import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultConfig, mergeConfigDefaults, validateConfig, materialize, atomicJson } from './config.mjs';

/** Save and Apply remain separate across restarts; a failed apply restores the last working settings. */
export function createApplyController({ directory, start, stop, ready, materializeConfig = materialize, log = console }) {
	const appliedFile = path.join(directory, 'applied-configuration.json');
	let applied, applying = false, lastFailure = false, startupError = '';
	try { applied = JSON.parse(readFileSync(appliedFile, 'utf8')); }
	catch (error) {
		if (error.code === 'ENOENT') applied = undefined;
		else {
			// Leave the file in place for recovery. A configuration problem must
			// not put the container into a restart loop before media can start.
			startupError = 'Applied configuration could not be read.';
			log.error('Applied configuration could not be read; media will start with default settings and the file is left untouched.');
		}
	}
	const checked = config => {
		if (config?.version !== 1 || !Number.isSafeInteger(config.revision) || config.revision < 0) throw Error('Unsupported configuration.');
		return validateConfig(config, { ...config, revision: config.revision - 1 });
	};
	if (applied) {
		try { applied = checked(mergeConfigDefaults(applied)); }
		catch (error) {
			// A bad applied file belongs to setup, not to the media process. Keep
			// the file untouched and boot media with defaults so the container and
			// the setup page stay reachable to save and apply a corrected config.
			startupError = error?.message || 'Applied configuration is invalid.';
			log.error('Applied configuration is invalid: ' + startupError + ' Media will start with default settings; the file is left untouched.');
			applied = undefined;
		}
	}
	async function launch(config) {
		const env = materializeConfig(config, directory);
		await ready(await start(env));
	}
	async function apply(candidate) {
		if (applying) throw Object.assign(Error('An apply is already in progress.'), { status: 409 });
		const config = checked(candidate);
		applying = true; lastFailure = false;
		try {
			await stop();
			await launch(config);
			atomicJson(appliedFile, config); applied = config; startupError = '';
		} catch {
			lastFailure = true;
			try { await stop(); await launch(applied || defaultConfig()); }
			catch {
				await stop();
				throw Object.assign(Error('Apply failed and media could not recover. Installation settings remain available.'), { status: 503 });
			}
			throw Object.assign(Error('New settings did not become ready. The previous configuration was restored.'), { status: 503 });
		} finally { applying = false; }
	}
	async function restart() {
		if (applying) throw Object.assign(Error('An apply is already in progress.'), { status: 409 });
		applying = true;
		try {
			await stop();
			await launch(applied || defaultConfig());
		} catch (error) {
			try { await stop(); } catch {}
			throw error;
		} finally { applying = false; }
	}
	// Validation errors must fail setup, not the launcher. When the persisted
	// file is invalid, start media with safe defaults without overwriting it.
	const boot = () => startupError ? launch(defaultConfig()) : apply(applied || defaultConfig());
	return { apply, restart, boot, status: () => ({ applying, appliedRevision: applied?.revision ?? -1, lastApplyFailed: lastFailure, ...(startupError ? { startupError } : {}) }) };
}
