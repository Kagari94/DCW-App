const fs = require('node:fs');const path = require('node:path');const crypto = require('node:crypto');
const { describeWritableRoots, validate } = require('./writableRoots');
const busy = new Set(['quiescing', 'review_ready', 'awaiting_review', 'saving_roots']);

// HTTP can prepare a review, never expand the sandbox policy. Only the fixed
// native helper's physical approval writes the authoritative JSON setting.
function createRootSettings({ root, policyRoot, backendRoot, runtimeHome, inspect, capabilities, reviewStatus, quiesce, atomic, read, changed, assertIdle, now = Date.now }) {
    const directory = path.join(root, 'Settings');fs.mkdirSync(directory, { recursive: true });
    const stateFile = path.join(directory, 'current.json');let operation, checking;
    let recordError = '';
    try { operation = read(stateFile);if (!/^[a-f0-9-]{36}$/.test(operation?.id || '')) throw Error('Invalid operation identity.'); }
    catch (error) { if (error.code !== 'ENOENT') recordError = 'Folder-list review record cannot be read: ' + error.message;operation = null; }
    const storage = op => path.join(directory, op.id);
    function status() {
        if (checking) return { state: 'checking', message: 'Checking the proposed folders and native helper.', busy: true };
        if (recordError) return { state: 'needs_attention', message: recordError, busy: true };
        if (!operation) return null;
        let native;try { native = read(path.join(storage(operation), 'status.json')); } catch (error) { if (error.code !== 'ENOENT') return { id: operation.id, state: 'needs_attention', message: 'Cannot read native review status: ' + error.message, busy: true }; }
        let state = operation.state, message = operation.message;
        if (native?.requestDigest === operation.digest && operation.ignoreNativeDigest !== operation.digest && ['awaiting_review', 'saving_roots', 'saved', 'failed', 'cancelled'].includes(native.state)) { state = native.state;message = native.message; }
        if (['review_ready', 'awaiting_review'].includes(state) && operation.expiresAt < now()) { state = 'expired';message = 'Folder list review expired; save again for a fresh review.'; }
        return { id: operation.id, state, message, busy: busy.has(state), requestPath: state === 'review_ready' ? operation.requestPath : '' };
    }
    const update = patch => { operation = { ...operation, ...patch };atomic(stateFile, operation);changed(); };
    // Retain eight recent reviews. Prune only recognized, week-old records whose
    // native process is gone; locked or unfamiliar files are never forced away.
    function trim() {
        const entries = fs.readdirSync(directory).filter(id => /^[a-f0-9-]{36}$/.test(id)).map(id => ({ id, time: fs.lstatSync(path.join(directory, id)).mtimeMs })).sort((a, b) => b.time - a.time);
        for (const row of entries.slice(8)) try {
            if (row.id === operation?.id || now() - row.time < 7 * 86400000) continue;
            const location = path.join(directory, row.id), stat = fs.lstatSync(location);if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
            let native;try { native = read(path.join(location, 'status.json')); } catch (e) { if (e.code !== 'ENOENT') continue; }
            if (native?.hostPid) { try { process.kill(native.hostPid, 0);continue; } catch (e) { if (e.code !== 'ESRCH') continue; } }
            const names = fs.readdirSync(location);if (names.some(n => !/^(?:ticket-[a-f0-9-]{36}|consumed-[a-f0-9-]{36}|control|cancel|status|receipt|settings-before)\.json$/.test(n))) continue;
            for (const name of names) { const file = path.join(location, name), s = fs.lstatSync(file);if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.size > 65536) throw Error('Unrecognized review record'); }
            for (const name of names) fs.unlinkSync(path.join(location, name));fs.rmdirSync(location);
        } catch { /* Preserve locked or changed records for diagnosis. */ }
    }
    async function save({ additionalWritableRoots, revision }) {
        assertIdle();if (status()?.busy) throw Object.assign(Error('Finish or cancel the current folder-list review.'), { status: 409 });
        const before = describeWritableRoots(policyRoot);
        if (revision !== before.revision) throw Object.assign(Error('The folder list changed. Refresh before saving.'), { status: 409 });
        const selected = validate({ version: 1, additionalWritableRoots });
        const contains = (a, b) => { const relative = path.relative(a, b);return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)); };
        for (const name of selected) if (name === path.parse(name).root || [root, policyRoot, runtimeHome, backendRoot].some(privateRoot => contains(name, privateRoot) || contains(privateRoot, name)))
            throw Error('Choose a project subfolder outside private companion settings; whole drives cannot be added.');
        const check = checking = crypto.randomUUID();let info;
        try {
            const component = await capabilities();if (component.folderPreparationProtocol !== 2) throw Error('Install the matching app/backend helper update before editing folder permissions.');
            info = await inspect(policyRoot);if (checking !== check) throw Error('Folder-list review cancelled.');
        } finally { if (checking === check) checking = null; }
        const id = crypto.randomUUID(), ticket = crypto.randomUUID();trim();
        if (fs.readdirSync(directory).filter(id => /^[a-f0-9-]{36}$/.test(id)).length >= 32) throw Error('Thirty-two folder reviews are retained. Finish/reconcile reviews; old recognized records are pruned after seven days.');
        operation = { id, ticket, state: 'quiescing', message: 'Stopping the owned engine before folder-list review.', createdAt: now() };fs.mkdirSync(storage(operation));update({});
        void (async () => {
            try {
                await quiesce();if (operation.id !== id || operation.state === 'cancelled') return;
                if (describeWritableRoots(policyRoot).revision !== revision) throw Error('The folder list changed while stopping the engine. Refresh and save again.');
                const expiresAt = now() + 300000, requestPath = path.join(storage(operation), 'ticket-' + ticket + '.json');
                const request = { kind: 'DCA.WritableRoots.1', action: 'roots', id, ticket, expiresAt, backendRoot, path: before.file, revision,
                    additionalWritableRoots: selected, previousRoots: before.additionalWritableRoots, ...info };
                request.path = before.file;
                if (Buffer.byteLength(JSON.stringify(request)) > 60000) throw Error('The reviewed folder list is too large. Use shorter folder paths.');
                atomic(requestPath, request);
                const digest = crypto.createHash('sha256').update(fs.readFileSync(requestPath)).digest('hex');
                // Native validation reads the same control record format as ACL review.
                atomic(path.join(storage(operation), 'control.json'), { ticket, stage: 'review_ready' });
                update({ state: 'review_ready', requestPath, digest, expiresAt, message: 'Review the exact added/removed folders in the native window.' });
            } catch (error) { if (operation.id === id) update({ state: 'failed', message: error.message }); }
        })();return status();
    }
    function cancel() {
        checking = null;
        if (!operation) return null;
        atomic(path.join(storage(operation), 'cancel.json'), { ticket: operation.ticket });
        atomic(path.join(storage(operation), 'control.json'), { ticket: operation.ticket, stage: 'cancelled' });
        update({ state: 'cancelled', message: 'Folder-list review cancelled. A list already committed can be changed with a new review.' });return status();
    }
    async function reconcile() {
        if (checking) throw Error('The folder list is still being checked. Cancel it or wait for the check to finish.');
        if (recordError) throw Error(recordError + ' Preserve the record and inspect FolderPreparations/Settings before manual recovery.');
        if (!operation) return null;
        if (operation.requestPath && (await reviewStatus(operation.requestPath)).active) return status();
        update({ state: 'interrupted', ignoreNativeDigest: operation.digest, message: 'Original helper is closed. Check the saved list; a committed change remains saved. No operation was replayed.' });return status();
    }
    return { status, save, cancel, reconcile, isBusy: () => !!status()?.busy };
}
module.exports = { createRootSettings };
