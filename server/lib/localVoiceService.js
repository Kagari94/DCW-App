const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { precision, localEndpoint, inspect, stop } = require('./pocketTtsPrecision');

async function probe(baseUrl) {
    try {
        const response = await fetch(baseUrl + '/openapi.json', { signal: AbortSignal.timeout(2000) });
        const doc = response.ok ? await response.json().catch(() => null) : null;
        return doc?.paths?.['/tts'] ? 'ready' : 'occupied';
    } catch (e) {
        return e.cause?.code === 'ECONNREFUSED' ? 'free' : 'unavailable';
    }
}
function launch(host, port, quantization = 'full') {
    const logPath = path.join(__dirname, '../data/voice-service.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = fs.openSync(logPath, 'a');
    try {
        // Use the existing cached installation/model; startup never installs tools.
        const args = ['--offline', 'pocket-tts', 'serve', '--host', host, '--port', String(port)];
        if (quantization === 'int8') args.push('--quantize');
        const child = spawn('uvx', args, {
            windowsHide: true, detached: true, shell: false,
            env: { ...process.env, HF_HUB_OFFLINE: '1' }, stdio: ['ignore', fd, fd],
        });
        child.unref(); return child;
    } finally { fs.closeSync(fd); }
}
function createLocalVoiceService({ getSettings, check = probe, start = launch, wait = delay, timeoutMs = 150000,
    inspectProcess = inspect, stopProcess = stop }) {
    let pending, ownedChild, state = { status: 'idle', message: 'Voice has not been started.' };
    async function run(settings = getSettings(), reconcile = false) {
        if (settings.ttsBackend !== 'pocket-tts') return state = { status: 'ready', message: 'Kokoro is available in the backend; its model loads on first speech.' };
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
        const child = ownedChild && ownedChild.exitCode === null ? ownedChild : start(url.hostname.replace(/^\[|\]$/g, ''), port, quantization);
        ownedChild = child;
        let failure;
        child.once('error', e => { failure = e; });
        child.once('exit', code => { failure = new Error(`Pocket TTS exited (${code}); see server/data/voice-service.log.`); });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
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
        throw new Error('Pocket TTS is still starting; check server/data/voice-service.log and retry.');
    }
    return {
        status: () => ({ ...state }),
        ensure() {
            if (pending) return pending;
            const job = run().catch(e => state = { status: 'error', message: e.message })
                .finally(() => { if (pending === job) pending = null; });
            pending = job;
            return job;
        },
        configure(settings) {
            const job = (pending || Promise.resolve()).then(() => run(settings, true))
                .catch(e => state = { status: 'error', message: e.message })
                .finally(() => { if (pending === job) pending = null; });
            pending = job;
            return job;
        },
    };
}
module.exports = { createLocalVoiceService };
