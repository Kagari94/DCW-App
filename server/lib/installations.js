const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const terminal = new Set(['completed', 'failed', 'cancelled', 'expired', 'reboot_required']);
const startedStates = new Set(['installing', 'verifying', 'cancel_requested', 'interrupted']);
const bad = (message, status = 400) => Object.assign(Error(message), { status });
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const text = (value, max, name) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) throw bad('Invalid ' + name + '.');
    return value.trim();
};
const json = file => { if (fs.statSync(file).size > 262144) throw bad('Installation record is too large.');return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); };
const atLeast = (actual, expected) => {
    const parse = v => typeof v === 'string' && /^v?\d+(\.\d+){1,5}$/.test(v) ? v.replace(/^v/, '').split('.').map(Number) : null;
    const a = parse(actual), b = parse(expected);if (!a || !b) return false;
    for (let i = 0; i < Math.max(a.length, b.length); i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); }return true;
};
function atomic(file, value) {
    const temp = file + '.' + crypto.randomUUID();fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx' });
    try { fs.renameSync(temp, file); } finally { try { fs.unlinkSync(temp); } catch {} }
}
// Recipes constrain the operation before any Windows token is changed. The
// independent helper repeats this validation; model-supplied arguments are never run.
function recipeArguments(recipe, scope, info) {
    if (!['user', 'machine'].includes(scope)) throw bad('Choose current-user or whole-PC scope.');
    if (recipe === 'msi') {
        if (info.extension !== '.msi' || !/^\{[A-Fa-f0-9-]{36}\}$/.test(info.productCode || '')) throw bad('This is not a readable MSI product.');
        if (scope === 'user' && !info.supportsPerUser) throw bad('This MSI does not advertise per-user support. Check vendor documentation before proposing a whole-PC installation.');
        return scope === 'machine' ? 'ALLUSERS=1 REBOOT=ReallySuppress' : 'ALLUSERS=2 MSIINSTALLPERUSER=1 REBOOT=ReallySuppress';
    }
    if (info.extension !== '.exe') throw bad('The selected EXE recipe needs an EXE installer.');
    if (recipe === 'vcredist' && scope === 'machine' && /Visual C\+\+/.test(info.name || '') && /x64/i.test(info.name || '')) return '/install /passive /norestart';
    throw bad('Unsupported installer or scope. Supported recipes: self-contained MSI, Visual C++ x64 redistributable (whole PC). Arbitrary elevated shell commands are not supported.');
}
function createInstallService({ root = process.env.COMPANION_INSTALL_STATE_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'DesktopCompanion/Installations'),
    helper = path.resolve(__dirname, '../bin/CompanionInstall.exe'), now = Date.now, platform = process.platform,
    inspect = async file => {
        const result = await execute(helper, ['--inspect', file], { windowsHide: true, timeout: 30000, maxBuffer: 262144 });
        return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
    }, reconcile = async file => {
        const result = await execute(helper, ['--job-status', file], { windowsHide: true, timeout: 30000, maxBuffer: 262144 });
        return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
    }, broadcast = event => require('../routes/events').broadcast(event) } = {}) {
    let preparing = false, closing = false, timer, lastFingerprint = '', sequence = Promise.resolve();
    const jobs = new Map();
    const turnRequests = new WeakMap();
    const safeDirectory = directory => {
        let current = path.resolve(directory);
        while (true) {
            if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw bad('Installation storage cannot use a junction or symbolic link.');
            const next = path.dirname(current);if (next === current) break;current = next;
        }
        fs.mkdirSync(directory, { recursive: true });
    };
    safeDirectory(root);
    const file = (job, name) => path.join(root, job.id, name);
    for (const name of fs.readdirSync(root)) if (UUID.test(name)) {
        try {
            const request = json(path.join(root, name, 'request.json'));
            if (request.id === name && request.protocol === 1 && request.expiresAt > 0) jobs.set(name, { ...request, requestDigest: digest(fs.readFileSync(path.join(root, name, 'request.json'))) });
        } catch { /* A damaged draft is not authority to execute anything. */ }
    }
    const get = id => { if (!UUID.test(id || '') || !jobs.has(id)) throw bad('Installation request not found.', 404);return jobs.get(id); };
    function state(job) {
        let result = { state: 'awaiting_review', message: 'Review this exact installation in the app. No administrator access has been granted.' };
        try {
            const value = json(file(job, 'status.json'));
            if (value.id === job.id && value.requestDigest === job.requestDigest && typeof value.state === 'string') result = value;
        } catch {}
        if (!terminal.has(result.state) && !startedStates.has(result.state) && fs.existsSync(file(job, 'consumed.json')))
            result = { ...result, state: 'interrupted', requiresReconcile: true, message: 'Start approval was consumed, but its result is not confirmed. Use Check status; never automatically retry.' };
        let cancelled = false;try { cancelled = json(file(job, 'cancel.json')).id === job.id; } catch {}
        if (!terminal.has(result.state) && !startedStates.has(result.state)) {
            if (cancelled) result = { state: 'cancelled', message: 'Approval revoked before installation started.' };
            else if (now() >= job.expiresAt) result = { state: 'expired', message: 'Approval expired. Prepare a fresh request to try again.' };
        } else if (cancelled && !terminal.has(result.state)) result = { ...result, requiresReconcile: result.requiresReconcile || result.state === 'interrupted', state: 'cancel_requested', message: 'Cancellation requested. The installer may need to finish or roll back safely; completed changes are not undone.' };
        return result;
    }
    function publicJob(job) {
        const result = state(job);
        // The independent elevated helper keeps its authenticated operation
        // files in place. Only a bounded diagnostic tail is mirrored centrally.
        const diagnosticLog = require('./diagnostic-logs.cjs').getLogs().adopt('Installations', file(job, 'log.txt'), 'installer.log', job.id);
        let unread = true;try { const read = json(file(job, 'read.json'));unread = read.requestDigest !== job.requestDigest || read.state !== result.state; } catch {}
        if (!terminal.has(result.state) && result.updatedAt && now() - result.updatedAt > 30000) {
            result.stale = true;result.message = 'Installation status stopped updating. Use Check status before trying again; an installer may still be running.';
        }
        const stateLabel = ({ awaiting_review: 'Waiting for your review', awaiting_windows: 'Waiting for Windows', staging: 'Preparing installation', installing: 'Installing', verifying: 'Checking installed software',
            cancel_requested: 'Cancellation requested', interrupted: 'Check installation status', expired: 'Approval expired', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', reboot_required: 'Restart required' })[result.state] || 'Status unavailable';
        return { ...job, ...result, id: job.id, requestDigest: job.requestDigest, stateLabel, unread, active: !terminal.has(result.state), diagnosticLog,
            requestPath: file(job, 'request.json'), expiresInSeconds: Math.max(0, Math.ceil((job.expiresAt - now()) / 1000)) };
    }
    function snapshot() {
        const entries = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).map(publicJob);
        return { protocol: 1, available: platform === 'win32' && fs.existsSync(helper), preparing, jobs: entries,
            note: 'Approval applies to one exact installation. Revoke prevents pending work; a running installer uses supported cancellation. It does not uninstall completed software.' };
    }
    const changed = () => broadcast({ type: 'installations_changed' });
    function refresh() {
        // Renew permission-to-present only, never permission to install. The helper
        // requires its own real user click and rejects a stale backend lease before launch.
        for (const job of jobs.values()) if (!terminal.has(state(job).state)) atomic(file(job, 'lease.json'), { id: job.id, until: now() + 15000 });
        const fingerprint = digest(JSON.stringify(snapshot().jobs.map(({ id, state, message, progress }) => [id, state, message, progress])));
        if (fingerprint !== lastFingerprint) { lastFingerprint = fingerprint;prune();changed(); }
    }
    timer = setInterval(() => { try { refresh(); } catch {} }, 5000);timer.unref();
    // A backend restart never restores an unconsumed approval. A consumed job
    // stays owned by its independent helper and requires explicit reconciliation.
    for (const job of jobs.values()) if (!terminal.has(state(job).state) && !startedStates.has(state(job).state)) cancel(job.id);
    async function propose(input, config = {}) {
        if (config.installationProtocol !== 1 || config.installationLocal !== true) throw bad('Installations require the updated native app connected to a backend on this PC.');
        if (closing || preparing) throw bad('Another installation is being prepared.', 409);
        if (platform !== 'win32' || !fs.existsSync(helper)) throw bad('The Windows installation helper is missing. Install the matching app/backend update.', 503);
        const source = text(input.path, 4096, 'installer path'), reason = text(input.reason, 1000, 'installation reason');
        if (!path.win32.isAbsolute(source) || source.startsWith('\\\\') || !/^[A-Za-z]:[\\/]/.test(source)) throw bad('Use an absolute local-drive installer path.');
        let sourceUrl = input.sourceUrl ? text(input.sourceUrl, 2048, 'source URL') : '';
        if (sourceUrl) { const u = new URL(sourceUrl);if (u.protocol !== 'https:' || u.username || u.password) throw bad('Installer source must be HTTPS without credentials.');
            sourceUrl = u.origin + u.pathname + (u.search ? '?[query omitted]' : ''); }
        preparing = true;
        try {
            const info = await inspect(source);
            if (closing || config.signal?.aborted) throw bad('Installation preparation was cancelled. Nothing was approved.', 409);
            if (!/^[a-f0-9]{64}$/.test(info.sha256 || '') || !Number.isSafeInteger(info.bytes) || info.bytes <= 0 || info.bytes > 2 * 1024 ** 3) throw bad('Installer size/hash could not be verified (maximum 2 GiB).');
            if (info.signature === 'invalid') throw bad('The installer signature is invalid. Obtain an intact installer from its official source.');
            const args = recipeArguments(input.recipe, input.scope, info);
            const free = input.scope === 'machine' ? info.freeMachineBytes : info.freeUserBytes;
            if (typeof free === 'number' && free < info.bytes + 128 * 1024 ** 2) throw bad('Not enough staging space plus a 128 MiB reserve. Free space first; the vendor may need more space for installation.');
            const installedVersion = [info.installedMachine, input.scope === 'user' ? info.installedUser : ''].find(value => atLeast(value, info.version));
            if (installedVersion) return { alreadyInstalled: true, name: info.name, installedVersion,
                verification: { status: 'verified', scope: 'Installed version read back from Windows; no installer was started.' } };
            const turn = config.signal && typeof config.signal === 'object' ? config.signal : null;
            const key = digest(JSON.stringify([config.conversationId || '', info.sha256, input.recipe, input.scope]));
            const previous = turn && turnRequests.get(turn)?.get(key);
            if (previous) return { ...(jobs.has(previous) ? { job: publicJob(jobs.get(previous)) } : {}), reused: true,
                note: 'This turn already prepared that exact operation. Use its existing status; after rejection/expiry wait for an explicit new user request before preparing it again.' };
            const request = { protocol: 1, id: crypto.randomUUID(), path: info.path, recipe: input.recipe, scope: input.scope, reason, sourceUrl,
                backendPid: info.callerPid || 0, backendStarted: info.callerStarted || '',
                sourceNote: sourceUrl ? 'URL supplied by the agent; provenance is not independently proven by this local file.' : 'Local file; download source unknown.',
                sha256: info.sha256, bytes: info.bytes, name: info.name || path.basename(source), version: info.version || 'Unknown',
                publisher: info.publisher || 'Unknown', signature: info.signature, productCode: info.productCode || '', supportsPerUser: !!info.supportsPerUser,
                arguments: args, locations: input.scope === 'machine' ? 'Whole PC; vendor-defined Program Files and system/registry locations.' : 'Current user; vendor-defined profile directories and user registry.',
                additionalDownloads: input.recipe === 'vcredist' ? 'Vendor bootstrapper may service shared system runtimes.' : 'MSI custom actions may make additional changes or downloads; they are part of this package approval.',
                cancellation: input.recipe === 'msi' ? 'Requests cancellation through Windows Installer; rollback can take time.' : 'Use the vendor installer Cancel control. The app will not force-kill it.',
                housekeeping: 'The helper removes its completed payload copy and up to eight marked staging folders older than 24 hours during an approved installation. Original downloads and vendor caches are retained.',
                conversationId: typeof config.conversationId === 'string' ? config.conversationId.slice(0, 120) : '',
                createdAt: now(), expiresAt: now() + 5 * 60 * 1000 };
            const same = [...jobs.values()].find(job => !terminal.has(state(job).state) && job.sha256 === request.sha256 && job.recipe === request.recipe && job.scope === request.scope);
            if (same) {
                if (turn) { if (!turnRequests.has(turn)) turnRequests.set(turn, new Map());turnRequests.get(turn).set(key, same.id); }
                return { job: publicJob(same), reused: true };
            }
            if ([...jobs.values()].some(job => !terminal.has(state(job).state))) throw bad('Finish or cancel the current installation first.', 409);
            safeDirectory(path.join(root, request.id));
            const raw = JSON.stringify(request);fs.writeFileSync(file(request, 'request.json'), raw, { flag: 'wx' });
            request.requestDigest = digest(raw);jobs.set(request.id, request);
            if (turn) { if (!turnRequests.has(turn)) turnRequests.set(turn, new Map());turnRequests.get(turn).set(key, request.id); }
            refresh();prune();changed();
            return { job: publicJob(request), ui: { type: 'installation_review', id: request.id },
                note: 'Awaiting direct user review in the app. Do not repeat this request or claim software is installed. User must review and approve; console/session permission is insufficient.' };
        } finally { preparing = false; }
    }
    function cancel(id) {
        const job = get(id);if (!terminal.has(state(job).state)) atomic(file(job, 'cancel.json'), { id, at: now() });
        changed();return { job: publicJob(job) };
    }
    function revoke() { for (const job of jobs.values()) cancel(job.id);return snapshot(); }
    async function reconcileJob(id) {
        const job = get(id), current = publicJob(job);
        if (terminal.has(current.state)) return { job: current };
        if (current.state !== 'interrupted' && !current.requiresReconcile && !current.stale) throw bad('The request is still current. Use its review or cancellation controls.', 409);
        const result = await reconcile(file(job, 'request.json'));
        if (result.active !== false) return { job: current, note: result.message || 'An installer may still be running. No retry was authorized.' };
        const verified = atLeast(result.installedVersion, job.version);
        atomic(file(job, 'status.json'), { id, requestDigest: job.requestDigest, state: verified ? 'completed' : 'failed', installedVersion: result.installedVersion || '',
            verification: verified ? 'Installed version read back from Windows.' : 'No installed version confirming success. Changes may still require manual uninstall.',
            message: result.message, updatedAt: now() });changed();return { job: publicJob(job) };
    }
    function prune() {
        const sorted = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
        for (let i = 0; i < sorted.length; i++) {
            const job = sorted[i];if (!terminal.has(state(job).state)) continue;
            if (i >= 10) try { fs.unlinkSync(file(job, 'log.txt')); } catch {}
            if (i < 50) continue;
            // Only individually named files in a validated UUID directory are
            // removed. Original installer payloads are never copied into this cache.
            for (const name of ['request.json', 'status.json', 'lease.json', 'cancel.json', 'consumed.json', 'read.json', 'log.txt']) try { fs.unlinkSync(file(job, name)); } catch {}
            try { fs.rmdirSync(path.join(root, job.id));jobs.delete(job.id); } catch {}
        }
    }
    return { snapshot, propose: (...args) => { const operation = sequence.then(() => propose(...args));sequence = operation.catch(() => {});return operation; },
        detail: id => ({ job: publicJob(get(id)) }), cancel, revoke, reconcile: reconcileJob,
        acknowledge: ids => { if (!Array.isArray(ids) || ids.length > 50) throw bad('Invalid notification IDs.');for (const id of ids) { const job = get(id);atomic(file(job, 'read.json'), { requestDigest: job.requestDigest, state: state(job).state }); }changed();return { read: true }; },
        log: id => { const job = get(id);let descriptor;try { descriptor = fs.openSync(file(job, 'log.txt'), 'r');const size = fs.fstatSync(descriptor).size, buffer = Buffer.alloc(Math.min(size, 262144));fs.readSync(descriptor, buffer, 0, buffer.length, Math.max(0, size - buffer.length));return { text: (size > buffer.length ? '[Earlier log truncated]\n' : '') + buffer.toString('utf8') }; } catch { return { text: 'No diagnostic log has been produced yet.' }; } finally { if (descriptor !== undefined) fs.closeSync(descriptor); } },
        close: () => { closing = true;clearInterval(timer);for (const job of jobs.values()) if (!startedStates.has(state(job).state)) cancel(job.id); }, refresh };
}
let singleton;
module.exports = { createInstallService, recipeArguments, terminal, getInstallService: () => singleton ||= createInstallService() };
