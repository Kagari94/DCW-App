const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { precision, localEndpoint, inspect, stop } = require('./pocketTtsPrecision');
const { createVoiceMaintenance, activeRuntime, offlineEnv } = require('./voiceMaintenance');

async function probe(baseUrl) {
    try {
        const response = await fetch(baseUrl + '/openapi.json', { signal: AbortSignal.timeout(2000) });
        const doc = response.ok ? await response.json().catch(() => null) : null;
        return doc?.paths?.['/tts'] ? 'ready' : 'occupied';
    } catch (e) {
        return e.cause?.code === 'ECONNREFUSED' ? 'free' : 'unavailable';
    }
}
async function launch(host, port, quantization = 'full') {
    const logs = require('./diagnostic-logs.cjs').getLogs();
    const tag = Date.now() + '-' + process.pid;
    const logPath = logs.snapshot('Voice', 'bootstrap-' + tag + '.log', 'Starting voice process.\nPrecision: ' + quantization + '\n');
    const voiceLog = logs.file('Voice', 'pocket-' + tag + '.log');
    const fd = fs.openSync(logPath, 'a');
    try {
        // Use the existing cached installation/model; startup never installs tools.
        const runtime = await activeRuntime(path.join(__dirname, '../data/voice-runtime'));
        const wrapper = [path.join(__dirname, 'voiceServe.py'), '--companion-pocket-tts-serve', '--log-root', logs.root,
            '--log-file', voiceLog, '--bootstrap-log', logPath, '--'];
        const args = runtime ? ['-I', '-B', ...wrapper, '--config', 'assets/config.yaml', '--default-voice', 'assets/default-voice.safetensors', '--host', host, '--port', String(port)] :
            ['--offline', '--from', 'pocket-tts', 'python', '-I', '-B', ...wrapper, '--host', host, '--port', String(port)];
        if (quantization === 'int8') args.push('--quantize');
        const child = spawn(runtime ? path.join(runtime.folder, 'python/python.exe') : 'uvx', args, {
            windowsHide: true, detached: true, shell: false,
            cwd: runtime?.folder, env: { ...offlineEnv(), COMPANION_LOG_ROOT: logs.root }, stdio: ['ignore', fd, fd],
        });
        child.once('error', error => {
            child.startFailure = error;
            fs.appendFileSync(logPath, require('./diagnostic-logs.cjs').redact('Could not launch ' + (runtime ? path.join(runtime.folder, 'python/python.exe') : 'uvx') + ': ' + error.message + '\n'));
        });
        child.logPath = voiceLog;child.bootstrapLogPath = logPath;
        child.unref(); return child;
    } finally { fs.closeSync(fd); }
}
function createLocalVoiceService({ getSettings, check = probe, start = launch, wait = delay, timeoutMs = 150000,
    inspectProcess = inspect, stopProcess = stop }) {
    let pending, ownedChild, closing = false, state = { status: 'idle', message: 'Voice has not been started.' };
    const logs = require('./diagnostic-logs.cjs').getLogs();
    let lastLegacyCheck = 0, loggedState = '';
    function diagnosticState() {
        const summary = state.status + ': ' + state.message;
        if (summary !== loggedState) { logs.event('Voice', summary);loggedState = summary; }
        // A pre-update Pocket process can remain loaded. Adopt only its latest
        // diagnostic tail; never move/truncate the file held by that live server.
        if (!ownedChild && Date.now() - lastLegacyCheck > 2000) {
            lastLegacyCheck = Date.now();logs.adopt('Voice', path.join(__dirname, '../data/voice-service.log'));
        }
        return { ...state, logRoot: logs.root, ...(ownedChild?.logPath ? { logFile: ownedChild.logPath, bootstrapLog: ownedChild.bootstrapLogPath } : {}) };
    }
    const failureState = error => {
        logs.event('Voice', 'Startup/reload failed: ' + error.message);
        state = { status: 'error', message: error.message + ' Logs: ' + logs.folder('Voice') };
        return diagnosticState();
    };
    const maintenance = createVoiceMaintenance({ getSettings, onPrepared: async () => {
        const result = await run();if (result.status !== 'ready') throw Error(result.message);
    } });
    async function run(settings = getSettings(), reconcile = false) {
        if (closing) throw Error('Server is stopping.');
        const quantization = precision(settings);
        const url = localEndpoint(settings);
        if (!url && reconcile) throw new Error('Precision can be changed only for a local Pocket TTS server.');
        if (!url)
            return state = { status: 'external', message: 'The configured voice endpoint is external; manage it separately.' };
        const base = url.origin, port = Number(url.port || 80);
        let initial = await check(base);
        if (initial === 'ready' && (reconcile || quantization === 'int8')) {
            const owner = await inspectProcess(port);
            if (!owner.managed) throw new Error('The voice server is not a recognized local Pocket TTS process; it was left running.');
            if (owner.quantization !== quantization) {
                // Apply owns a deliberate model reload. The process helper
                // checks port, PID, start time and Pocket's serve command first.
                state = { status: 'starting', message: 'Reloading Pocket TTS precision...', quantization };
                await stopProcess(port, owner);
                ownedChild = null;
                for (let attempt = 0; attempt < 40; attempt++) {
                    initial = await check(base);
                    if (initial === 'free') break;
                    await wait(100);
                }
                if (initial !== 'free') throw new Error('The voice port did not close after stopping Pocket TTS.');
            }
        }
        if (initial === 'ready') return state = { status: 'ready', message: 'Pocket TTS is ready.', quantization };
        if (initial !== 'free') throw new Error('Voice address is in use or unavailable; the existing service was left alone.');
        state = { status: 'starting', message: 'Starting Pocket TTS from the existing installation...', quantization };
        if (closing) throw Error('Server is stopping.');
        const child = ownedChild && ownedChild.exitCode === null ? ownedChild : await start(url.hostname.replace(/^\[|\]$/g, ''), port, quantization);
        ownedChild = child;
        let failure = child.startFailure;
        child.once('error', e => { failure = e; });
        child.once('exit', code => { failure = new Error(`Pocket TTS exited (${code}). Open Voice > Start / repair voice service. Diagnostics: ${logs.folder('Voice')}`); });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (closing) throw Error('Server is stopping.');
            if (failure) throw failure;
            if (await check(base) === 'ready') {
                if (reconcile || quantization === 'int8') {
                    const owner = await inspectProcess(port);
                    if (!owner.managed || owner.quantization !== quantization) throw new Error('Pocket TTS did not start with the selected precision.');
                }
                return state = { status: 'ready', message: 'Pocket TTS is ready.', quantization };
            }
            await wait(1000);
        }
        throw new Error('Pocket TTS is still starting; check ' + logs.folder('Voice') + ' and retry.');
    }
    return {
        status: diagnosticState, maintenance,
        ensure() {
            if (closing) return Promise.resolve({ status: 'stopped', message: 'Server is stopping.' });
            if (maintenance.busy()) return Promise.resolve({ status: 'starting', message: 'Voice preparation is running; see Settings > Voice.' });
            if (pending) return pending;
            const job = maintenance.reload().then(() => maintenance.busy() ? { status: 'starting', message: 'Voice preparation is running; see Settings > Voice.' } : run()).then(result => result.status === 'starting' ? { ...result, logRoot: logs.root } : diagnosticState()).catch(failureState)
                .finally(() => { if (pending === job) pending = null; });
            pending = job;
            return job;
        },
        configure(settings) {
            if (closing) return Promise.resolve({ status: 'stopped', message: 'Server is stopping.' });
            if (maintenance.busy()) return Promise.resolve({ status: 'error', message: 'Wait for voice preparation to finish before changing precision.' });
            const job = (pending || Promise.resolve()).then(() => run(settings, true))
                .then(() => diagnosticState()).catch(failureState)
                .finally(() => { if (pending === job) pending = null; });
            pending = job;
            return job;
        },
        async close({ includeVoice = false } = {}) {
            closing = true;await maintenance.close();await pending;
            if (!includeVoice) return;
            const url = localEndpoint(getSettings());
            if (!url) return;
            const port = Number(url.port || 80), owner = await inspectProcess(port);
            if (owner.running && !owner.managed) throw Error('The voice port belongs to an unrecognized process; it was left running.');
            if (owner.managed) await stopProcess(port, owner);
        },
    };
}
module.exports = { createLocalVoiceService };
