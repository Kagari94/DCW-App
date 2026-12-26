const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const { DEFAULT_ROOT } = require('./workspace');
const { loadWritableRoots, describeWritableRoots } = require('./writableRoots');
const { createRootSettings } = require('./folderRootSettings');
const progressRecords = require('./folderProgress');
const { runtimeLocation } = require('./runtimeLocation');
const { getLogs } = require('../diagnostic-logs.cjs');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const busyStates = new Set(['quiescing', 'reconciling', 'review_ready', 'awaiting_review', 'preparing', 'undoing', 'verifying', 'cancel_requested']);
const fail = (message, status = 400) => Object.assign(Error(message), { status });
const key = value => path.resolve(value).toLowerCase();
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
function physical(folder) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.length > 4096) throw fail('Use an existing absolute physical folder.');
    for (let current = path.resolve(folder); ; current = path.dirname(current)) {
        if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw fail('Folder operation paths cannot contain junctions or symlinks.');
        if (path.dirname(current) === current) break;
    }
    return fs.realpathSync(folder);
}
function atomic(file, value) {
    const temporary = file + '.' + crypto.randomUUID();fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx' });
    try { fs.renameSync(temporary, file); } finally { try { fs.unlinkSync(temporary); } catch {} }
}
function read(file) {
    const stat = fs.lstatSync(file);if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024) throw fail('Invalid folder-operation record.');
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
const optional = file => { try { return read(file); } catch (error) { if (error.code === 'ENOENT') return null;throw error; } };
const contains = (parent, child) => { const relative = path.relative(parent, child);return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)); };

function createFolderPreparationService({
    root = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'DesktopCompanion/FolderPreparations'),
    policyRoot = DEFAULT_ROOT, runtimeRoot = path.resolve(__dirname, '../../harness-runtime'),
    backendRoot = path.resolve(__dirname, '../..'),
    runtimeHome = runtimeLocation(policyRoot), helper = path.resolve(__dirname, '../../bin/CompanionInstall.exe'),
    inspect = async name => JSON.parse((await execute(helper, ['--inspect-folder', name], { windowsHide: true, timeout: 15000, maxBuffer: 65536 })).stdout.replace(/^\uFEFF/, '')),
    capabilities = async () => JSON.parse((await execute(helper, ['--folder-capabilities'], { windowsHide: true, timeout: 10000, maxBuffer: 65536 })).stdout),
    reviewStatus = async request => JSON.parse((await execute(helper, ['--folder-status', request], { windowsHide: true, timeout: 15000, maxBuffer: 65536 })).stdout),
    quiesce = () => require('./service').getHarnessService().pauseForFolderChange(),
    runWorker, broadcast = event => require('../../routes/events').broadcast(event), now = Date.now,
} = {}) {
    let closing = false, timer, refreshing = false, component = {}, describedAt = 0;
    const observations = new Map(), offers = new Map();
    const jobs = new Map(), workers = new Map(), workerChecks = new Map();
    // Control/receipt files describe one selected root, never its entire tree.
    // Keep a short ticket trail; locked live reviews and unknown files survive.
    function trimTickets(job, current) {
        const directory = path.join(root, job.id);
        const tickets = fs.readdirSync(directory).filter(name => /^ticket-[a-f0-9-]{36}\.json$/.test(name))
            .map(name => ({ name, time: fs.lstatSync(path.join(directory, name)).mtimeMs })).sort((a, b) => b.time - a.time);
        for (const row of tickets.slice(8)) {
            if (row.name === 'ticket-' + current + '.json') continue;
            try { read(path.join(directory, row.name));fs.unlinkSync(path.join(directory, row.name));
                const consumed = path.join(directory, row.name.replace('ticket-', 'consumed-'));if (fs.existsSync(consumed)) { const marker = fs.lstatSync(consumed);if (marker.isFile() && !marker.isSymbolicLink() && marker.nlink === 1 && marker.size === 0) fs.unlinkSync(consumed); }
            } catch { /* Do not force-delete a locked or unrecognized record. */ }
        }
    }
    fs.mkdirSync(root, { recursive: true });physical(root);fs.mkdirSync(policyRoot, { recursive: true });physical(policyRoot);
    for (const id of fs.readdirSync(root)) if (UUID.test(id)) {
        try { const job = read(path.join(root, id, 'proposal.json'));if (job.id === id && job.version === 1) jobs.set(id, job); } catch { /* Damaged records never authorize an operation. */ }
    }
    const file = (job, name) => path.join(root, job.id, name);
    const get = id => { if (!UUID.test(id || '') || !jobs.has(id)) throw fail('Folder preparation not found.', 404);return jobs.get(id); };
    const control = job => optional(file(job, 'control.json')) || { stage: 'proposed', disabled: false };
    const changed = () => { broadcast({ type: 'folder_preparations_changed' }); };
    function update(job, patch) { const previous = control(job);atomic(file(job, 'control.json'), { ...previous, ...patch, ...(patch.stage && patch.stage !== previous.stage ? { phaseStartedAt: now() } : {}), updatedAt: now() });if (['prepared', 'undone'].includes(patch.stage)) describedAt = 0;changed(); }
    function receipt(job) {
        const value = optional(file(job, 'receipt.json'));
        if (value && (value.id !== job.id || value.path !== job.path || value.identity !== job.identity || value.sid !== job.sid)) throw fail('Folder receipt identity changed.');
        return value;
    }
    function detail(job) {
        const c = control(job), r = receipt(job), native = optional(file(job, 'status.json'));
        const matching = native && native.id === job.id && native.requestDigest === c.ticketDigest;
        let state = c.stage, message = c.message || 'Review the selected folder before changing permissions.';
        if (matching && ['awaiting_review', 'preparing', 'undoing', 'failed', 'cancelled'].includes(native.state) && !['prepared', 'undone', 'interrupted', 'verifying', 'verification_failed', 'verification_cancelled'].includes(c.stage)) { state = native.state;message = native.message; }
        if (r?.state === 'undone' && !['quiescing', 'reconciling', 'review_ready', 'awaiting_review', 'preparing'].includes(state)) state = 'undone';
        if (['review_ready', 'awaiting_review'].includes(state) && c.expiresAt < now()) { state = 'expired';message = 'The direct review expired. Request a fresh review.'; }
        let recorded, rawProgress, recordError = '';
        try { recorded = optional(file(job, 'verification.json')); } catch (error) { recordError = 'Cannot read verification result: ' + error.message; }
        const verification = progressRecords.proofMatches(recorded, job, c) ? recorded : null;
        try { rawProgress = optional(file(job, 'progress.json')); } catch (error) { recordError = 'Cannot read verification progress: ' + error.message; }
        const workerProgress = progressRecords.matching(rawProgress, job, c) ? rawProgress : null;
        const applied = !!r && ['prepared', 'already_ready'].includes(r.state);
        let progress = { phase: state || 'proposed', message, phaseStartedAt: c.phaseStartedAt || job.createdAt, updatedAt: c.updatedAt || job.createdAt };
        if (matching && ['preparing', 'undoing'].includes(state)) progress.phaseStartedAt = native.operationStartedAt || native.updatedAt;
        if (workerProgress && (['verifying', 'reconciling', 'cancel_requested'].includes(c.stage))) progress = workerProgress;
        if (c.stage === 'prepared') progress = { ...progress, phase: verification?.ok && verification.cleanupComplete ? 'verified' : 'unverified', message: verification?.ok && verification.cleanupComplete ? message : 'Permissions applied; no current verified result. Run a fresh review/check.' };
        if (['verification_failed', 'verification_cancelled', 'interrupted'].includes(c.stage)) progress.phase = c.stage;
        if (recordError) progress = { ...progress, phase: 'status_unavailable', message: recordError };
        const verified = !recordError && c.stage === 'prepared' && !!verification?.ok && verification.cleanupComplete === true;
        const canUndo = !!r?.added && r.state !== 'undone';
        return { ...job, state, message, disabled: !!c.disabled, canUndo, added: !!r?.added, verification, progress, permissionApplied: applied, verified,
            attention: !!recordError || ['verification_failed','verification_cancelled','interrupted','failed'].includes(state) || (c.stage === 'prepared' && !verified),
            updatedAt: c.updatedAt || job.createdAt, reviewStartedAt: c.reviewStartedAt || job.createdAt,
            logPath: c.logPath || '',
            busy: busyStates.has(state) && state !== 'proposed', ticket: c.ticket || '',
            requestPath: state === 'review_ready' ? c.requestPath : '', action: c.action || 'prepare',
            mutation: "Add only this account's inheritable WRITE_OWNER; do not change owners, denies or protected-child inheritance.",
            undo: 'Stop this root’s capabilities, then directly review Undo in Permissions. Only the app-added account rule is removed.' };
    }
    function snapshot() {
        const settings = describeWritableRoots(policyRoot), configured = new Set(settings.additionalWritableRoots.map(key));
        return { version: 2, jobs: [...jobs.values()].map(job => ({ ...detail(job), configured: configured.has(key(job.path)) })).sort((a, b) => b.createdAt - a.createdAt),
            configuredRoots: settings.additionalWritableRoots, rootSettings: settings, rootEdit: rootSettings.status(), component,
            folders: settings.additionalWritableRoots.map(name => ({ path: name, ...(observations.get(key(name)) || { state: 'not_checked', message: 'Check folder permissions before preparation.' }) })),
            backendPid: process.pid, nodeExecutable: process.execPath, runtimeHome, helper, minimumHelperProtocol: 2, folderProgressVersion: 1 };
    }
    async function describe(force = false) {
        if (force || now() - describedAt > 15000 || !describedAt) {
            describedAt = now();try {
                const capability = await capabilities();component = { ...capability, ready: capability.folderPreparationProtocol === 2 };
                if (!component.ready) component.error = 'The folder helper is outdated. Install the matching App and Backend update.';
            } catch (error) { component = { ready: false, error: 'The folder helper is missing or outdated. Install the matching App and Backend update. ' + error.message }; }
            const settings = describeWritableRoots(policyRoot);
            await Promise.all(settings.additionalWritableRoots.map(async name => {
                try { const info = await inspect(physical(name));observations.set(key(name), { ...info, state: info.writeOwner === 0 && info.writeDac === 0 ? 'host_ready' : 'needs_review', message: 'Host access checks are not restricted write verification.' }); }
                catch (error) { observations.set(key(name), { state: 'unavailable', message: error.message }); }
            }));
        }return snapshot();
    }
    function assertIdle() {
        if (closing || rootSettings.isBusy() || [...jobs.values()].some(job => detail(job).busy)) throw fail('A folder review/setup/verification is active. Finish or cancel it before starting another agent task.', 409);
    }
    function allowedRoots(roots) { const latest = new Map();for (const job of [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) latest.set(key(job.path), job);return roots.filter(name => !latest.has(key(name)) || !control(latest.get(key(name))).disabled); }
    async function propose({ path: target, reason }, config = {}) {
        if (closing) throw fail('The server is stopping.', 409);
        const selected = physical(target), configured = loadWritableRoots(policyRoot);
        if (!configured.some(name => key(name) === key(selected))) throw fail('Only an explicitly configured extra writable root can be prepared.');
        if ([root, runtimeHome, path.resolve(__dirname, '../..')].some(name => contains(selected, path.resolve(name)))) throw fail('Choose a project folder outside backend/private security storage.');
        const info = await inspect(selected);
        if (info.ownerSid !== info.sid || info.writeDac !== 0) throw fail('The current account must own the folder and be able to manage its ACL; automatic ownership/elevation is unavailable.');
        const existing = [...jobs.values()].find(job => key(job.path) === key(selected) && job.identity === info.identity && job.sid === info.sid);
        if (existing) return { job: detail(existing), ui: { type: 'folder_preparation_review', id: existing.id }, note: 'Use the existing direct review; do not repeat it or claim the folder is writable.' };
        if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) throw fail('Give a brief reason for preparing this folder.');
        if (jobs.size >= 48) throw fail('Too many retained folder records. Review/undo existing preparations first.');
        const job = { version: 1, id: crypto.randomUUID(), path: selected, identity: info.identity, sid: info.sid, account: info.account, reason: reason.trim(), createdAt: now(), conversationId: config.conversationId || null };
        fs.mkdirSync(path.join(root, job.id));atomic(file(job, 'proposal.json'), job);jobs.set(job.id, job);changed();
        return { job: detail(job), ui: { type: 'folder_preparation_review', id: job.id }, note: 'Direct user review is required. No ACL was changed. Console/session allowances cannot approve preparation; do not poll or repeat while awaiting the user.' };
    }
    async function offerFailures(failures) {
        // Only validated runtime root failures reach here. The fixed host
        // inspector proves eligibility; model text cannot authorize a repair.
        for (const failure of failures || []) {
            let target;try { target = physical(failure.path); } catch { continue; }
            if (!loadWritableRoots(policyRoot).some(name => key(name) === key(target))) continue;
            const previous = offers.get(key(target));if (previous && now() - previous < 15000) continue;offers.set(key(target), now());
            try {
                const info = await inspect(target);observations.set(key(target), { ...info, state: 'blocked', message: String(failure.reason || 'Windows ACL setup failed.').slice(0, 3000) });
                if (info.ownerSid === info.sid && info.writeDac === 0 && info.writeOwner === 5 && info.persistentAcls !== false) {
                    await propose({ path: target, reason: 'Windows sandbox setup failed. This account owns the folder and can edit its ACL, but lacks WRITE_OWNER for the integrity label. Review the fixed preparation.' });
                } else changed();
            } catch (error) { observations.set(key(target), { state: 'unavailable', message: error.message });changed(); }
        }
    }
    function startWorker(job, mode, resultFile) {
        const attempt = crypto.randomUUID();
        const request = { version: 1, mode, id: job.id, path: job.path, identity: job.identity, runtimeRoot, runtimeHome, helper,
            attempt, resultFile, progressFile: file(job, 'progress.json'), cancelFile: file(job, 'cancel.json'), ticket: control(job).ticket || '', ticketDigest: control(job).ticketDigest || '', journalDirectory: path.join(runtimeHome, 'external-grants') };
        update(job, { workerAttempt: attempt, workerMode: mode, workerPid: 0, workerFinished: false, progressVersion: 1 });
        const input = file(job, 'probe-' + crypto.randomUUID() + '.json');atomic(input, request);
        if (runWorker) return Promise.resolve(runWorker(request)).then(value => { const result = { cleanupComplete: true, ...value, id: job.id, identity: job.identity, ticket: request.ticket, requestDigest: request.ticketDigest, attempt };atomic(resultFile,result);return result; });
        return new Promise((resolve, reject) => {
            const logs = getLogs(), bootstrap = logs.snapshot('Harness', 'folder-' + mode + '-' + crypto.randomUUID() + '.log', 'Starting fixed folder worker.\n', job.id);
            const fd = fs.openSync(bootstrap, 'a');let child;
            try { child = spawn(process.execPath, [path.join(__dirname, 'folderProbe.mjs'), '--companion-folder-probe', input, '--bootstrap-log', bootstrap], {
                windowsHide: true, detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, COMPANION_LOG_ROOT: logs.root },
            }); } finally { fs.closeSync(fd); }
            workers.set(job.id, child);update(job, { workerPid: child.pid || 0, logPath: bootstrap });child.unref();
            child.once('error', reject);child.once('close', code => {
                workers.delete(job.id);try { fs.unlinkSync(input); } catch {}
                try { const result = optional(resultFile);if (code !== 0 || !progressRecords.proofMatches(result,job,{workerAttempt:attempt,ticket:request.ticket,ticketDigest:request.ticketDigest}) || !result?.ok) reject(fail(result?.attempt === attempt && result.error || 'Folder worker exited with '+code+'. Open Harness logs.'));else resolve(result); }
                catch (error) { reject(fail('Cannot read the folder worker result: '+error.message)); }
            });
        });
    }
    async function prepareReview(job, action) {
        try {
            await quiesce();if (control(job).stage === 'cancel_requested') throw fail('Folder review cancelled.');update(job, { stage: 'reconciling', message: 'Reconciling only this app’s retired folder capabilities...' });
            await startWorker(job, 'recover', file(job, 'recovery.json'));
            if (closing || control(job).stage === 'cancel_requested') throw fail('Folder review was cancelled before approval.');
            const info = await inspect(job.path);
            if (info.identity !== job.identity || info.sid !== job.sid || info.ownerSid !== job.sid) throw fail('The folder/account/owner changed. Prepare a fresh request.');
            if (action === 'undo' && !detail(job).canUndo) throw fail('This folder has no owned preparation to undo.');
            const ticket = crypto.randomUUID(), requestPath = file(job, 'ticket-' + ticket + '.json');
            const request = { ...job, ...info, kind: 'DCA.FolderPreparation.1', action, ticket, backendRoot, expiresAt: now() + 300000 };
            atomic(requestPath, request);
            trimTickets(job, ticket);
            update(job, { stage: 'review_ready', message: 'Ready for the helper’s direct user review.', action, ticket, requestPath, ticketDigest: hash(fs.readFileSync(requestPath)), expiresAt: request.expiresAt });
        } catch (error) { update(job, { stage: 'interrupted', message: error.message }); }
    }
    function review(id, action) {
        const job = get(id);if (!['prepare', 'undo'].includes(action)) throw fail('Choose prepare or undo.');
        assertIdle();if (action === 'undo' && !detail(job).canUndo) throw fail('No owned preparation to undo.');
        if (action === 'prepare' && !loadWritableRoots(policyRoot).some(name => key(name) === key(job.path))) throw fail('This folder was removed from the additional writable folder list. Only Undo is available.');
        try { fs.unlinkSync(file(job, 'cancel.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        update(job, { stage: 'quiescing', action, generation: crypto.randomUUID(), ticket: '', ticketDigest: '', requestPath: '', workerAttempt: '', workerMode: '', reviewStartedAt: now(), disabled: action === 'undo' || control(job).disabled, message: 'Stopping the owned engine before folder permission review...' });
        void prepareReview(job, action);return detail(job);
    }
    function cancel(id) {
        const job = get(id), c = control(job);if (!detail(job).busy) return detail(job);atomic(file(job, 'cancel.json'), { ticket: c.ticket || '', requestedAt: now() });
        if (detail(job).busy) update(job, { stage: 'cancel_requested', message: 'Cancellation requested; the current Windows propagation step must finish before safe cleanup.' });
        else update(job, { stage: 'cancelled', message: 'Cancelled without approving a new permission change.' });return detail(job);
    }
    async function reconcile(id) {
        const job = get(id), c = control(job);
        if (['prepared','undone','verification_failed','verification_cancelled'].includes(c.stage)) return detail(job);
        if (workers.has(id)) return detail(job);
        if (c.workerPid) { try { process.kill(c.workerPid, 0);throw fail('The original worker may still be active. Wait for safe completion.', 409); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
        if (c.requestPath) {
            try {
                const status = await reviewStatus(c.requestPath);
                if (c.workerMode === 'probe' && ['verifying','cancel_requested'].includes(c.stage)) {
                    if (status.verificationState !== 'ended') return detail(job);
                    update(job, { stage: 'verification_failed', workerFinished: true, message: 'Permissions remain applied; the verification process ended without a current final result or confirmed cleanup. Inspect the worker log or run a fresh review.' });return detail(job);
                }
                if (status.active) return detail(job);
            } catch (error) { throw fail('Could not confirm the original helper has stopped: ' + error.message, 409); }
        }
        const r = receipt(job);
        update(job, { stage: r?.state === 'undone' ? 'undone' : 'interrupted', message: 'Original helper is closed. Review Undo for a partial change, or a fresh preparation review. No operation was replayed.' });return detail(job);
    }
    // Windows preparation and restricted verification are separate outcomes.
    // A current proof is final only after temporary capability cleanup succeeds.
    function finishVerification(job, proof) {
        const c = control(job);if (!['verifying','cancel_requested'].includes(c.stage) || !progressRecords.proofMatches(proof,job,c)) return false;
        const cancelled = !!proof.cancelled || c.stage === 'cancel_requested';
        const ok = proof.ok && proof.cleanupComplete === true && !cancelled;
        update(job, { stage: ok ? 'prepared' : cancelled && proof.cleanupComplete ? 'verification_cancelled' : 'verification_failed', workerFinished: true,
            disabled: ok ? false : c.disabled,
            message: ok ? proof.note || 'Current restricted tests and temporary-access cleanup passed.' : 'Permissions remain applied; ' + (proof.error || (cancelled ? 'verification cancelled.' : 'verification or cleanup could not be confirmed.')) });return true;
    }
    async function refresh() {
        if (refreshing || closing) return;refreshing = true;
        try {
            for (const job of jobs.values()) {
                const c = control(job), native = optional(file(job, 'status.json')), r = receipt(job);
                if (c.stage === 'verifying' || (c.stage === 'cancel_requested' && c.workerMode === 'probe')) {
                    let proof;try { proof = optional(file(job, 'verification.json')); } catch { /* A current worker may still replace an earlier damaged record. No result is assumed. */ }
                    if (finishVerification(job,proof)) continue;
                    if (!runWorker && !workers.has(job.id) && c.requestPath && now() - (workerChecks.get(job.id) || 0) > 5000) {
                        workerChecks.set(job.id,now());
                        try { const status = await reviewStatus(c.requestPath);
                            if (status.verificationState === 'ended') update(job,{stage:'verification_failed',workerFinished:true,message:'Permissions remain applied; verification stopped before a final result or confirmed cleanup. Open its log or run a fresh review.'});
                        } catch (error) { getLogs().event('Harness','Cannot confirm folder verification worker status: '+error.message); }
                    }
                    continue;
                }
                if (!native || native.requestDigest !== c.ticketDigest) continue;
                if (['prepared', 'already_ready'].includes(native.state) && r && ['review_ready', 'awaiting_review', 'preparing'].includes(c.stage)) {
                    const generation = c.generation;
                    update(job, { stage: 'verifying', message: 'Verifying fresh restricted root and child writes...' });
                    void startWorker(job, 'probe', file(job, 'verification.json')).then(result => {
                        if (control(job).generation === generation) finishVerification(job,result);
                    }, error => { if (control(job).generation === generation) {
                        let proof;try { proof = optional(file(job,'verification.json')); } catch (readError) { error.message += ' | '+readError.message; }
                        if (!finishVerification(job,proof)) update(job,{stage:'verification_failed',workerFinished:true,message:'Permissions remain applied; verification needs attention: '+error.message});
                    } });
                } else if (native.state === 'undone' && c.stage !== 'undone') update(job, { stage: 'undone', disabled: true, message: native.message });
            }
        } finally { refreshing = false; }
    }
    function revokeAll() {
        for (const job of jobs.values()) { if (detail(job).busy) cancel(job.id);update(job, { generation: crypto.randomUUID(), disabled: true, message: 'Model access disabled. Directly review Undo to remove the app-added Windows account rule.' }); }
        void quiesce();return snapshot();
    }
    async function close() { closing = true;clearInterval(timer);if (rootSettings.isBusy()) rootSettings.cancel();for (const job of jobs.values()) if (detail(job).busy) cancel(job.id); }
    const rootSettings = createRootSettings({ root, policyRoot, backendRoot, inspect, capabilities, runtimeHome,
        reviewStatus,
        quiesce, atomic, read, changed: () => { describedAt = 0;changed(); }, assertIdle, now });
    timer = setInterval(() => void refresh().catch(error => getLogs().event('Harness', 'Folder status refresh: ' + error.message)), 1000);timer.unref();
    return { snapshot, describe, detail: id => detail(get(id)), propose, offerFailures, review, cancel, reconcile, revokeAll, assertIdle, allowedRoots,
        saveRoots: rootSettings.save, cancelRootEdit: rootSettings.cancel, reconcileRootEdit: rootSettings.reconcile, close, refresh, storageRoot: root };
}
let shared;
function getFolderPreparationService() { return shared ||= createFolderPreparationService(); }
module.exports = { createFolderPreparationService, getFolderPreparationService, physical, atomic };
