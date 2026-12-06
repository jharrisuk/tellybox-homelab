import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSetup } from './admin.mjs';
import { createApplyController } from './apply.mjs';
import { createRestartSupervisor } from './restart-supervisor.mjs';
import { assertSetupUiBundle } from './ui-bundle.mjs';

// Fail fast rather than publish a listener whose API answers while the setup page 404s.
try { assertSetupUiBundle(); }
catch (error) {
	console.error(error.code === 'SETUP_UI_BUNDLE_MISSING' ? error.message : 'Tellybox setup UI bundle could not be verified. Rebuild from this source tree or restore homelab/public.');
	process.exit(1);
}

const directory = path.resolve(process.env.HOMELAB_DATA || './private');
let child, stopping = false;
const status = () => ({ running: Boolean(child && child.exitCode === null && child.signalCode === null), ...controller.status() });
const supervisor = createRestartSupervisor({ restart: () => controller.restart(), status });
async function stop() {
	supervisor.cancel();
	if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
	const current = child, exited = once(current, 'exit'); current.kill('SIGTERM');
	const timer = setTimeout(() => current.kill('SIGKILL'), 5000);
	await exited; clearTimeout(timer);
}
let controller;
try {
	controller = createApplyController({ directory, stop,
		start: async environment => {
			supervisor.startup();
			const instance = randomUUID();
			const env = { ...process.env, ...environment, HOMELAB_INSTANCE: instance };
			child = spawn(process.execPath, ['server.mjs'], { cwd: path.dirname(fileURLToPath(new URL('../server.mjs', import.meta.url))), env, stdio: ['ignore', 'inherit', 'inherit'] });
			child.on('error', () => { console.error('Media process could not start. Setup remains available.'); supervisor.schedule(); });
			child.on('exit', () => {
				if (stopping || controller.status().applying) return;
				console.error('Media process stopped. Check setup and apply again if it does not recover.');
				supervisor.schedule();
			});
			return { process: child, instance };
		},
		ready: async ({ process: current, instance }) => {
			// Readiness requires a real response from this child, not an optimistic spawn result.
			for (let i = 0; i < 60; i++) {
				await new Promise(resolve => setTimeout(resolve, 200));
				if (!current.pid || current.exitCode !== null || current.signalCode !== null) throw Error('Media process exited.');
				try { const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8082}/homelab-ready`, { signal: AbortSignal.timeout(500) }); if (r.ok && (await r.json()).instance === instance) return; } catch {}
			}
			throw Error('Media process did not become ready.');
		}
	});
} catch (error) {
	// Setup is the repair surface: a settings/controller failure must not take
	// the container down. The apply route reports unavailable until it is fixed.
	console.error('Installation settings could not be loaded: ' + (error?.message || 'unknown error') + ' Setup remains available; media was not started.');
	controller = {
		apply: async () => { throw Object.assign(Error('Installation settings could not be loaded.'), { status: 503 }); },
		restart: async () => {},
		boot: async () => {},
		status: () => ({ applying: false, appliedRevision: -1, lastApplyFailed: true, startupError: error?.message || 'Installation settings could not be loaded.' })
	};
}
const applyWithRecovery = async config => {
	try { return await controller.apply(config); }
	finally {
		// A child that exits after readiness must not leave the installation down
		// simply because the apply call itself completed. A controller that never
		// loaded settings has nothing to restart, so leave the setup surface be.
		if (!status().running && !controller.status().startupError) supervisor.schedule();
	}
};
const setup = createSetup({ directory, apply: applyWithRecovery, status, allowedHosts:process.env.SETUP_ALLOWED_HOSTS || '' });
const listener = setup.app.listen(Number(process.env.SETUP_PORT || 8990), process.env.SETUP_BIND || '127.0.0.1', () => console.log('Tellybox setup is available on the configured private binding, port ' + (process.env.SETUP_PORT || 8990) + '. First setup code: bootstrap.json in the configuration directory (read locally; do not publish).'));
await controller.boot().catch(() => console.error('Media is not ready. Use the setup page to configure this installation.'));
if (!status().running && controller.status().appliedRevision >= 0) supervisor.schedule();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { stopping = true; supervisor.dispose(); await stop(); listener.close(); process.exit(0); });
