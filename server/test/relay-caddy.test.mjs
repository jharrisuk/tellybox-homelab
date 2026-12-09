import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relayMediaCaddyBlock, relayMediaCaddySite, scopedCaddyScript, workerDeployment } from '../homelab/relay-worker.mjs';

const relay = { hostname: 'watch.example.com', homeTailscaleIp: '100.100.10.20' };
/* Shell paths are handed to POSIX sh, so use forward slashes on every host. */
const shPath = value => String(value).split(path.sep).join('/');
function posixShell() {
	const probe = spawnSync('sh', ['-c', 'command -v awk >/dev/null 2>&1 && command -v mktemp >/dev/null 2>&1 && command -v cp >/dev/null 2>&1']);
	return !probe.error && probe.status === 0;
}
// Stub the privileged commands the generated script calls, keep awk/mktemp/cp/grep
// real, and point the backup directory at the fixture. `caddy` exits with the
// requested status so both the accept and reject paths can be exercised.
function caddyHarness(t) {
	if (!posixShell()) { t.skip('Needs a POSIX shell, awk and mktemp'); return null; }
	const root = mkdtempSync(path.join(os.tmpdir(), 'relay-caddy-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = path.join(root, 'bin'), backups = path.join(root, 'backups'), log = path.join(root, 'commands.log');
	mkdirSync(bin); mkdirSync(backups); writeFileSync(log, '');
	const stub = (name, body) => {
		const file = path.join(bin, name);
		writeFileSync(file, '#!/bin/sh\n' + body.split('@LOG@').join(shPath(log)) + '\n'); chmodSync(file, 0o755);
	};
	stub('id', 'echo 0');
	stub('systemctl', 'exit 0');
	// A failing install must still be detectable: the stub really copies, like `install`.
	stub('install', 'printf \'install %s\\n\' "$*" >> "@LOG@"\n[ "$1" = "-d" ] && exit 0\ncat "$3" > "$4"');
	const target = path.join(root, 'Caddyfile');
	const original = 'one.example.test {\n\thandle {\n\t\trespond 200\n\t}\n}\n\nwatch.example.test {\n\thandle {\n\t\trespond 200\n\t}\n}\n';
	writeFileSync(target, original);
	return {
		target, original, backups,
		run(site, caddyExit) {
			stub('caddy', 'printf \'caddy %s\\n\' "$*" >> "@LOG@"\nexit ' + caddyExit);
			const script = scopedCaddyScript({ mediaPort: 18086, caddyFile: target, site: 'watch.example.test' });
			const file = path.join(root, 'scoped.sh');
			writeFileSync(file, script); chmodSync(file, 0o755);
			const result = spawnSync('sh', [file, target, site], { encoding: 'utf8',
				env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, TELLYBOX_RELAY_BACKUP_DIR: backups } });
			return { ...result, commands: readFileSync(log, 'utf8') };
		}
	};
}
test('media prefix is a scoped handle before the home proxy and strips viewer credentials', () => {
	const block = relayMediaCaddyBlock({ mediaPort: 18086 });
	assert.match(block, /handle \/relay-media\/\*/);
	assert.match(block, /handle \/internal\/\*/);
	assert.doesNotMatch(block, /handle \/homelab/);
	assert.match(block, /header_up -Cookie/);
	assert.match(block, /header_up -Authorization/);
	assert.match(block, /header_up -X-JServer-App/);
	assert.match(block, /reverse_proxy 127\.0\.0\.1:18086/);
	const site = relayMediaCaddySite(relay, { mediaPort: 18086 });
	assert.ok(site.indexOf('handle /relay-media/*') < site.indexOf('reverse_proxy 100.100.10.20:8083'));
	assert.match(site, /respond @private 404/);
	assert.match(site, /\/internal\/\*/);
});
test('local origin CORS is exact and never wildcard or credential-bearing', () => {
	const block = relayMediaCaddyBlock({ mediaPort: 18086, localOrigin: 'http://192.168.1.10:8082/' });
	assert.match(block, /Access-Control-Allow-Origin "http:\/\/192\.168\.1\.10:8082"/);
	assert.match(block, /Vary Origin/);
	assert.doesNotMatch(block, /Allow-Origin "\*"|Allow-Credentials/);
	assert.throws(() => relayMediaCaddyBlock({ localOrigin: 'http://user:secret@example.test' }));
});
test('scoped Caddy edit backs up, validates and restores on reload failure', () => {
	const script = scopedCaddyScript({ mediaPort: 18086, caddyFile: '/etc/caddy/home-relay.Caddyfile', site: 'watch.example.test' });
	assert.match(script, /Caddyfile\.\$\(date/);
	assert.ok(script.indexOf('caddy validate') < script.indexOf('install -m 644'));
	assert.match(script, /cp "\$backup" "\$target"/);
	assert.match(script, /handle\[\[:space:\]\]\*/);
	assert.match(script, /watch\.example\.test/);
	assert.doesNotMatch(script, /cat > \/etc\/caddy\/Caddyfile|rm -rf \/etc\/caddy|ufw/);
	assert.match(script, /already present\. Nothing changed/);
});
test('main private control mapping is idempotent and preserves existing serve entries', async () => {
	const { mainWorkerControlScript, workerActivationScript } = await import('../homelab/relay-worker.mjs');
	const main = mainWorkerControlScript({ mainPort: 8083 });
	assert.match(main, /tailscale serve --yes --bg --tcp 8083/);
	assert.match(main, /already exists\. Nothing changed/);
	const worker = workerActivationScript({ controlPort: 18087 });
	assert.match(worker, /tailscale serve --yes --bg --tcp 18087/);
	assert.match(worker, /preserved/);
});
test('preflight records private peer identity and rejects serve-port conflicts without changing anything', async () => {
	const { parseWorkerPreflight } = await import('../homelab/relay-worker.mjs');
	const ok = `TELLYBOX_OS=ubuntu 24.04\nTELLYBOX_IP=100.100.10.20\nTELLYBOX_TS_VERSION=1.104.2\nTELLYBOX_PODMAN=/usr/bin/podman\nTELLYBOX_PING_OK=1\nTELLYBOX_SERVE_BEGIN\n|-- tcp://relay.example.test:9191 (tailnet only)\n|--> tcp://127.0.0.1:9192\nTELLYBOX_SERVE_END\n`;
	const ready = parseWorkerPreflight(ok);
	assert.equal(ready.ready, true); assert.equal(ready.ip, '100.100.10.20'); assert.deepEqual(ready.conflicts, []);
	const conflict = parseWorkerPreflight(ok.replace('tcp://127.0.0.1:9192', 'tcp://127.0.0.1:9192\n|-- tcp://relay.example.test:18087'));
	assert.equal(conflict.ready, false); assert.match(conflict.conflicts.join(' '), /18087/);
	const noPing = parseWorkerPreflight(ok.replace('PING_OK=1', 'PING_OK=0'));
	assert.equal(noPing.checks.mainReachable, false);
});
test('Podman worker deployment is isolated and does not touch existing services or the owner API', () => {
	const { unit, serve, setup } = workerDeployment({ worker: { workerId: 'relay-worker', image: 'localhost/tellybox-relay-worker:test',
		tailscaleIp: '100.100.10.20', mediaPort: 18086, controlPort: 18087, mainControlKeyFile: '/root/main-control.pem',
		mainHeartbeatUrl: 'http://100.100.10.11:8083/internal/worker/heartbeat', upstreamUrl: 'http://host.containers.internal:9192' }, mainMediaPublicKeyFile: '/root/main-media.pem' });
	assert.match(unit, /podman run/);
	assert.match(unit, /--read-only/);
	assert.match(unit, /--cap-drop=ALL/);
	assert.match(unit, /--network=slirp4netns:allow_host_loopback=true/);
	assert.match(unit, /host\.containers\.internal:10\.0\.2\.2/);
	assert.match(unit, /127\.0\.0\.1:18086:18086/);
	assert.doesNotMatch(unit, /docker\.sock|--privileged|--network=host|existing-engine|existing-proxy|:owner/);
	assert.match(serve, /tailscale serve --yes --bg --tcp 18087/);
	assert.doesNotMatch(setup, /apt-get install docker|systemctl restart caddy|Caddyfile/);
});
test('the candidate Caddyfile is what gets validated, never the file already installed', () => {
	const script = scopedCaddyScript({ mediaPort: 18086, caddyFile: '/etc/caddy/home-relay.Caddyfile', site: 'watch.example.test' });
	assert.match(script, /caddy validate --config "\$next" --adapter caddyfile/);
	assert.doesNotMatch(script, /caddy validate --config \/etc\/caddy\/Caddyfile/);
	assert.ok(script.indexOf('caddy validate --config "$next"') < script.indexOf('install -m 644 "$next" "$target"'));
	assert.match(script, /caddy validate[\s\S]*No change\.[\s\S]*install -m 644/);
	// The no-site path stays, but only as a warned-about fallback.
	assert.match(script, /test -n "\$site" \|\| echo "Warning: no site given/);
	assert.match(scopedCaddyScript({ mediaPort: 18086 }), /test -n "\$site" \|\| echo "Warning: no site given/);
	assert.throws(() => scopedCaddyScript({ mediaPort: 18086, site: 'watch.example.test; reboot' }), /plain hostname/);
});
test('a malformed candidate Caddyfile is rejected before anything is installed', t => {
	const h = caddyHarness(t); if (!h) return;
	const result = h.run('watch.example.test', 1);
	assert.equal(result.status, 10, result.stdout + result.stderr);
	assert.match(result.stdout + result.stderr, /Caddy validation failed\. No change\./);
	assert.deepEqual(readFileSync(h.target), Buffer.from(h.original), 'the installed Caddyfile must be untouched');
	assert.doesNotMatch(result.commands, /^install -m 644/m, 'a rejected candidate is never installed');
	const validate = result.commands.split('\n').find(line => line.startsWith('caddy validate'));
	assert.ok(validate, 'validation was attempted');
	const candidate = validate.slice(validate.indexOf('--config ') + 9).split(' ')[0];
	assert.notEqual(shPath(candidate).toLowerCase(), shPath(h.target).toLowerCase(), 'validate the candidate, not the old file');
	assert.doesNotMatch(candidate, /Caddyfile$/);
});
test('the relay block is inserted into the named site, not the first handle block', t => {
	const h = caddyHarness(t); if (!h) return;
	const result = h.run('watch.example.test', 0);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const installed = readFileSync(h.target, 'utf8');
	const inserted = installed.indexOf('handle /relay-media/*');
	assert.ok(inserted > installed.indexOf('watch.example.test {'), 'the block belongs to the public site');
	assert.ok(installed.indexOf('one.example.test {') < installed.indexOf('watch.example.test {'));
	assert.equal((installed.match(/handle \/relay-media\/\*/g) || []).length, 1);
	assert.match(installed, /Tellybox relay media worker/);
	assert.match(result.commands, /^install -m 644/m);
	// Running it again changes nothing.
	const second = h.run('watch.example.test', 0);
	assert.equal(second.status, 0);
	assert.match(second.stdout, /already present\. Nothing changed/);
});
test('worker IDs that would become extra podman arguments are refused', () => {
	const base = { tailscaleIp: '100.100.10.20', mainControlKeyFile: '/root/main-control.pem', mainHeartbeatUrl: 'http://100.100.10.11:8083/internal/worker/heartbeat' };
	for (const workerId of ['x --privileged', 'relay worker', 'relay;reboot', 'relay$(id)', 'relay`id`', '../../relay']) {
		assert.throws(() => workerDeployment({ worker: { ...base, workerId }, mainMediaPublicKeyFile: '/root/main-media.pem' }), /worker ID/, JSON.stringify(workerId));
	}
	const { unit } = workerDeployment({ worker: { ...base, workerId: 'relay-worker_1:2' }, mainMediaPublicKeyFile: '/root/main-media.pem' });
	assert.match(unit, /-e RELAY_WORKER_ID=relay-worker_1:2 \\/);
});
