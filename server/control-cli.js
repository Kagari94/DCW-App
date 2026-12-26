// Native UI companion: no shell command strings, credentials in arguments or
// persistent supervisor. The process exits after one explicit local action.
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const owner = require('./lib/serverOwnership');
const { localEndpoint, inspect, stop } = require('./lib/pocketTtsPrecision');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function portFree(port) {
    return new Promise(resolve => {
        const server = net.createServer();server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
}
async function stopVoice() {
    const settings = require('./settings').getSettings(), url = localEndpoint(settings);
    if (!url) return 'External voice service was left alone.';
    const port = Number(url.port || 80), identity = await inspect(port);
    if (!identity.running) return 'Voice service is stopped.';
    if (!identity.managed) throw Error('Voice port belongs to an unrecognized process; it was left running.');
    await stop(port, identity);
    const until = Date.now() + 5000;while (!await portFree(port) && Date.now() < until) await delay(200);
    if (!await portFree(port)) throw Error('The voice port did not close.');
    return 'Voice service stopped.';
}
async function control({ port, force = false, expectedId = '', includeVoice = false } = {}) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid local server port.');
    let record;
    try { record = JSON.parse(await fs.readFile(owner.statePath(port), 'utf8')); }
    catch {
        if (await portFree(port)) return { ok: true, state: 'stopped', message: 'Backend is already stopped. ' + (includeVoice ? await stopVoice() : 'Voice service left unchanged.') };
        throw Error('This backend has no server-control record. Activate the updated backend once, then use these controls.');
    }
    if (record.version !== 1 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(record.id) || record.project?.toLowerCase() !== owner.project.toLowerCase() || record.port !== port || !record.owner || !Array.isArray(record.children)) throw Error('The server-control identity file is invalid.');
    if (expectedId && expectedId !== record.id) throw Error('The server instance changed. Refresh before stopping it.');
    const inspected = await owner.processes('Inspect', { pid: record.owner.pid, port });
    const alive = inspected.running && owner.same(inspected.identity, record.owner) && inspected.backend;
    if (inspected.running && !alive && inspected.owners.includes(record.owner.pid)) throw Error('The recorded server PID belongs to another process; it was left alone.');
    if (inspected.owners.some(pid => pid !== record.owner.pid)) throw Error('Another process owns the server port; it was left alone.');
    let captured = (await owner.processes('Collect', { records: record.children })).records;
    if (alive && !force) {
        try {
            const token = JSON.parse(await fs.readFile(path.join(owner.project, 'server/data/auth.json'), 'utf8')).token;
            const headers = { 'x-app-token': token, 'Content-Type': 'application/json', 'x-companion-user-action': 'server-control' };
            const base = `http://127.0.0.1:${port}`;
            const response = await fetch(base + '/api/server/control', { headers, signal: AbortSignal.timeout(3000) });
            const current = response.ok ? await response.json() : null;
            if (current?.id !== record.id || current.project?.toLowerCase() !== record.project.toLowerCase()) throw Error('The HTTP server identity could not be confirmed.');
            const result = await fetch(base + '/api/server/control/stop', { method: 'POST', headers,
                body: JSON.stringify({ instanceId: record.id, includeVoice }), signal: AbortSignal.timeout(3000) });
            if (!result.ok) throw Error('The server refused the stop request.');
            const until = Date.now() + 20000;
            while (Date.now() < until) {
                const check = await owner.processes('Inspect', { pid: record.owner.pid });
                if (!check.running || !owner.same(check.identity, record.owner)) break;
                await delay(250);
            }
        } catch (error) { return { ok: false, forceAvailable: true, instanceId: record.id, error: error.message + ' Use Force stop if the server is stuck.' }; }
    }
    const remaining = await owner.processes('Inspect', { pid: record.owner.pid });
    if (remaining.running && owner.same(remaining.identity, record.owner)) {
        if (!force) return { ok: false, forceAvailable: true, instanceId: record.id, error: 'Graceful shutdown timed out. Force stop is available for this verified instance.' };
        captured = [...captured, { ...record.owner, exact: true }];
    }
    // A worker snapshot survives its launcher's exit. Cleanup also works when the
    // backend has already died, without trusting a now-reused parent PID.
    if (captured.length) await owner.processes('Stop', { records: captured });
    const last = JSON.parse(await fs.readFile(owner.statePath(port), 'utf8'));
    if (last.id !== record.id) throw Error('Another server instance appeared during shutdown; it was left alone.');
    const late = (await owner.processes('Collect', { records: last.children })).records;
    if (late.length) await owner.processes('Stop', { records: late });
    if (alive && !force && last.state !== 'stopped') throw Error('Server stopped without confirming all cleanup: ' + (last.error || 'retry Stop to check remaining helpers before starting again.'));
    const leftovers = await owner.processes('Collect', { records: captured });
    if (leftovers.records.length) throw Error('Some recorded helper processes did not stop.');
    if (!await portFree(port)) throw Error('The server port is still occupied; no new server was started.');
    const voiceMessage = includeVoice ? await stopVoice() : 'Voice service left running if it was already started.';
    return { ok: true, state: 'stopped', instanceId: record.id, message: 'Companion backend and its recorded helpers stopped. ' + voiceMessage };
}
async function main() {
    require('./lib/diagnostic-logs.cjs').getLogs().event('Backend', 'Server control helper: Node ' + process.versions.node + ' at ' + process.execPath + '; PID ' + process.pid);
    const args = process.argv.slice(2), value = name => { const i = args.indexOf(name);return i >= 0 ? args[i + 1] : undefined; };
    const output = value('--output');
    if (!output || !path.isAbsolute(output)) throw Error('A local result file is required.');
    const started = Date.now();let result;
    try { result = await control({ port: Number(value('--port')), force: args.includes('--force'), expectedId: value('--expected-id'), includeVoice: args.includes('--include-voice') }); }
    catch (error) { result = { ok: false, error: error.message }; }
    result.elapsedMs = Date.now() - started;
    await fs.writeFile(output, JSON.stringify(result), { flag: 'wx' });process.exitCode = result.ok ? 0 : 1;
}
if (require.main === module) main().catch(error => { console.error(error.message);process.exitCode = 1; });
module.exports = { control, portFree };
