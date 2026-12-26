const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { localEndpoint } = require('./pocketTtsPrecision');
const { exportPack, importPack, inventory } = require('./voicePack');
const execute = promisify(execFile);
const fail = message => Object.assign(new Error(message), { status: 400 });
const offlineEnv = () => ({ ...process.env, HF_HUB_OFFLINE: '1', UV_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' });

async function activeRuntime(root) {
    try {
        const record = JSON.parse(await fs.readFile(path.join(root, 'active.json'), 'utf8'));
        if (!/^[a-f0-9-]{36}$/.test(record.id)) throw Error('Invalid local voice installation record.');
        const folder = path.join(root, 'versions', record.id);
        await fs.access(path.join(folder, 'python', 'python.exe'));await fs.access(path.join(folder, 'assets', 'config.yaml'));
        return { ...record, folder };
    } catch (error) { if (error.code === 'ENOENT') return null;throw error; }
}
function runCommand(command, args, { signal, progress = () => {}, onSpawn = () => {}, online = false, cwd, timeoutMs = 900000 } = {}) {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();let output = '', lines = '', lastError = '', settled = false;
        const started = new Date().toISOString();
        const child = spawn(command, args, { cwd, windowsHide: true, shell: false, env: online ? { ...offlineEnv(), HF_HUB_OFFLINE: '0', UV_OFFLINE: '0' } : offlineEnv() });
        let metadata = Promise.resolve();
        child.once('spawn', () => { metadata = Promise.resolve(onSpawn({ pid: child.pid, startedAt: started }));metadata.catch(() => {}); });
        async function abort() {
            if (child.exitCode !== null || settled || !child.pid) return;
            try {
                if (process.platform === 'win32') await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'voiceJobStop.ps1'),
                    '-JobProcessId', String(child.pid), '-ParentProcessId', String(process.pid), '-StartedAfter', started], { windowsHide: true, timeout: 10000 });
                else child.kill('SIGTERM');
            } catch (error) { progress('Cancellation could not stop the preparation process yet; waiting for its exit.'); }
        }
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true;abort(); }, timeoutMs);timeout.unref?.();signal?.addEventListener('abort', abort, { once: true });
        child.stdout.on('data', bytes => {
            output = (output + bytes.toString()).slice(-20000);lines += bytes.toString();
            let at;while ((at = lines.indexOf('\n')) >= 0) { const line = lines.slice(0, at);lines = lines.slice(at + 1);try { const item = JSON.parse(line);if (item.stage) progress(item.stage);if (item.error) lastError = item.error; } catch { /* uv/Python may emit plain progress too. */ } }
            lines = lines.slice(-20000);
        });
        child.stderr.on('data', bytes => { lastError = (lastError + bytes.toString()).slice(-12000); });
        const finish = error => { if (settled) return;settled = true;clearTimeout(timeout);signal?.removeEventListener('abort', abort);metadata.then(() => error ? reject(error) : resolve(output), reject); };
        child.once('error', finish);
        child.once('exit', code => finish(signal?.aborted ? Object.assign(Error('Voice operation cancelled.'), { name: 'AbortError' }) : timedOut ? Error('Voice preparation timed out; retry with the saved cache.') : code === 0 ? null : Error(lastError.trim().slice(-5000) || `Voice preparation exited (${code}).`)));
    });
}
async function findPython(online, options) {
    let output;
    try { output = await runCommand('uv', ['--offline', 'python', 'find', '3.12'], options); }
    catch {
        if (!online) throw fail('Python 3.12 or uv is missing. Use an offline voice pack, or select Allow downloads for this repair only.');
        options.progress('Installing the required Python runtime.');await runCommand('uv', ['python', 'install', '3.12'], { ...options, online: true });
        output = await runCommand('uv', ['--offline', 'python', 'find', '3.12'], options);
    }
    return output.trim().split(/\r?\n/).at(-1);
}
function createVoiceMaintenance({ getSettings, root = path.join(__dirname, '../data/voice-runtime'), voiceDir = path.join(__dirname, '../data/voices'),
    executePython = runCommand, locatePython = findPython, onPrepared = async () => {}, now = Date.now } = {}) {
    let job = null, controller = null, log = '', tail = '', current = null;
    const progress = text => {
        tail = String(text).slice(0, 1500);log = (log + new Date().toISOString() + ' ' + tail + '\n').slice(-16000);
        require('./diagnostic-logs.cjs').getLogs().event('Voice', tail, job?.id);
    };
    const snapshot = () => ({ operation: job ? { ...job, elapsedSeconds: Math.round(((job.finishedAt || now()) - job.startedAt) / 1000) } : null,
        runtime: current ? { ready: true, folder: current.folder, bytes: current.bytes, packageVersion: '4.0.1' } : { ready: false }, message: tail });
    const journal = path.join(root, 'operation.json');
    const reload = async () => {
        current = await activeRuntime(root);
        if (!job || job.status !== 'running') {
            try {
                const saved = JSON.parse(await fs.readFile(journal, 'utf8'));
                if (!/^[a-f0-9-]{36}$/.test(saved.id) || !Number.isInteger(saved.ownerPid) || saved.ownerPid <= 0) throw Error('Voice preparation record is invalid; inspect the local installation log.');
                job = { ...saved, status: 'running', recovered: true };progress('A previous voice preparation was interrupted. Cancel it before starting another repair. No new download permission was restored.');
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return snapshot();
    };
    async function cleanOwned(folder) {
        const resolved = path.resolve(folder), versions = path.resolve(root, 'versions');
        if (path.dirname(resolved) !== versions || !/^[a-f0-9-]{36}$/.test(path.basename(resolved))) throw Error('Invalid temporary runtime path.');
        try { if ((await fs.lstat(resolved)).isSymbolicLink()) throw Error('Redirected runtime retained.');await fs.rm(resolved, { recursive: true, force: true }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    async function activate(folder, id, stats) {
        const record = { version: 1, id, bytes: stats.bytes, preparedAt: now() };
        const temporary = path.join(root, 'active-' + id + '.json');await fs.writeFile(temporary, JSON.stringify(record), { flag: 'wx' });
        // Add missing named voices only. Existing user voice files, including a
        // same-name profile with different contents, are never overwritten.
        await fs.mkdir(voiceDir, { recursive: true });
        for (const name of await fs.readdir(path.join(folder, 'voices'))) {
            if (path.extname(name).toLowerCase() !== '.safetensors') continue;
            await fs.copyFile(path.join(folder, 'voices', name), path.join(voiceDir, name), require('node:fs').constants.COPYFILE_EXCL).catch(error => { if (error.code !== 'EEXIST') throw error; });
        }
        await fs.rename(temporary, path.join(root, 'active.json'));const previous = current;current = { ...record, folder };
        // Retain one previous validated generation as fallback, not an endless
        // history of runtimes. Immutable payloads normally share hardlinks.
        for (const name of await fs.readdir(path.join(root, 'versions'))) {
            if (/^[a-f0-9-]{36}$/.test(name) && name !== id && name !== previous?.id) await cleanOwned(path.join(root, 'versions', name)).catch(() => {});
        }
    }
    // The flag is request-owned, never written into settings or an active grant.
    // Only explicit repair may use the network; importing/exporting stay offline.
    function start(input = {}) {
        if (job?.status === 'running') throw Object.assign(Error('A voice operation is already running.'), { status: 409 });
        if (!localEndpoint(getSettings())) throw fail('Select and apply a local Pocket TTS service first.');
        if (!['repair', 'export', 'import'].includes(input.action)) throw fail('Unknown voice operation.');
        if (input.allowDownloads !== undefined && typeof input.allowDownloads !== 'boolean') throw fail('Download permission must be a checkbox value.');
        if (input.allowDownloads && input.action !== 'repair') throw fail('Online permission applies only to explicit repair.');
        if (input.action !== 'repair' && (typeof input.path !== 'string' || !path.isAbsolute(input.path) || path.extname(input.path).toLowerCase() !== '.dcavoice')) throw fail('Choose an absolute .dcavoice file path on the backend PC.');
        if (input.action === 'export' && path.resolve(input.path).startsWith(path.resolve(root) + path.sep)) throw fail('Export the backup outside the active voice installation folder.');
        const settings = getSettings(), id = randomUUID(), ownController = new AbortController();controller = ownController;const signal = ownController.signal;
        // A single user operation has a finite lifetime, including copying and
        // checksums as well as subprocesses. It grants no later download retry.
        const deadline = setTimeout(() => ownController.abort(Error('Voice operation timed out after 30 minutes. Retry using the retained cache.')), 30 * 60000);deadline.unref?.();
        const operation = { id, action: input.action, status: 'running', startedAt: now() };
        job = operation;log = '';progress('Starting ' + input.action + '.');
        const folder = path.join(root, 'versions', id), request = path.join(root, id + '.request.json');
        let outcome = 'done';
        const work = (async () => {
            await fs.mkdir(path.join(root, 'versions'), { recursive: true });
            const lock = await fs.open(journal, 'wx').catch(error => { if (error.code === 'EEXIST') throw Error('Another or interrupted voice preparation exists. Refresh and cancel it before retrying.');throw error; });
            try { await lock.writeFile(JSON.stringify({ ...operation, ownerPid: process.pid })); }
            catch (error) { await lock.close();await fs.unlink(journal).catch(() => {});throw error; }
            await lock.close();
            try { await reload(); } catch (error) { if (input.action !== 'repair') throw error;current = null;progress('Local installation record is invalid; preparing a verified replacement.'); }
            const options = { signal, progress, onSpawn: async worker => {
                const temporary = journal + '.' + id;await fs.writeFile(temporary, JSON.stringify({ ...operation, ownerPid: process.pid, worker }));await fs.rename(temporary, journal);
                await require('./serverOwnership').trackChild(worker);
            } };
            const verify = async location => executePython(path.join(location, 'python/python.exe'), ['-I', '-B', path.join(__dirname, 'voiceInstall.py'),
                'verify', '--root', location, '--speech', ...(settings.pocketTts?.quantization === 'int8' ? ['--quantize'] : [])], { ...options, cwd: location });
            if (input.action === 'import') {
                const info = await importPack(input.path, folder, options);progress('Validating restored offline voice files.');
                await verify(folder);
                signal.throwIfAborted();await activate(folder, id, info);
            } else {
                let needsPreparation = !current;
                if (input.action === 'repair' && current) {
                    // The permanent installation is independent of uv's cache.
                    // Reuse it before looking for a downloader or another Python.
                    progress('Checking the retained offline voice installation.');
                    try { await verify(current.folder); }
                    catch (error) { signal.throwIfAborted();needsPreparation = true;progress('Retained files need repair; preparing a verified replacement.'); }
                }
                if (needsPreparation) {
                    const python = await locatePython(input.allowDownloads === true, options);
                    let selected = '';try { selected = decodeURIComponent(path.posix.basename(new URL(settings.pocketTts?.voice || '').pathname)); } catch { /* Default built-in voice. */ }
                    await fs.writeFile(request, JSON.stringify({ root: folder, voiceDir, defaultVoice: selected, allowDownloads: input.allowDownloads === true }), { flag: 'wx' });
                    await executePython(python, ['-I', '-B', path.join(__dirname, 'voiceInstall.py'), 'prepare', '--request', request], { ...options, online: input.allowDownloads === true });
                    signal.throwIfAborted();progress('Checking offline model loading and speech.');
                    await verify(folder);
                    signal.throwIfAborted();progress('Checksumming the retained local runtime files.');await activate(folder, id, await inventory(folder, signal));
                }
                if (input.action === 'export') {
                    progress('Writing offline voice pack to the chosen file.');const info = await exportPack(current.folder, input.path, options);
                    operation.output = input.path;operation.outputBytes = info.bytes;
                }
            }
            signal.throwIfAborted();
            if (input.action !== 'export') await onPrepared();
            progress(input.action === 'export' ? 'Offline voice pack exported and checksummed.' : 'Local voice files are ready. Ordinary startup stays offline.');
        })().catch(async error => {
            outcome = signal.aborted && !signal.reason?.message?.includes('timed out') ? 'cancelled' : 'error';operation.error = String(signal.aborted ? signal.reason?.message || error.message : error.message).slice(-5000);progress(operation.error);
            if (current?.id !== id) await cleanOwned(folder).catch(error => progress('Temporary files retained: ' + error.message));
        }).finally(async () => {
            clearTimeout(deadline);
            await fs.unlink(request).catch(() => {});
            try { const saved = JSON.parse(await fs.readFile(journal, 'utf8'));if (saved.id === id) await fs.unlink(journal); } catch {}
            operation.finishedAt = now();operation.status = outcome;
            require('./diagnostic-logs.cjs').getLogs().finish('Voice', id);
        });
        completion = work;work.catch(() => {});return snapshot();
    }
    let completion;
    return { snapshot, reload, start, busy: () => job?.status === 'running',
        async close() { controller?.abort(Error('Server stopping.'));await completion; },
        cancel(id) {
            if (job?.id !== id || job.status !== 'running') throw fail('That voice operation is no longer running.');
            if (job.recovered) {
                const previous = job;
                (async () => {
                    if (previous.worker) await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'voiceJobStop.ps1'),
                        '-JobProcessId', String(previous.worker.pid), '-ParentProcessId', String(previous.ownerPid), '-StartedAfter', previous.worker.startedAt], { windowsHide: true, timeout: 15000 });
                    await cleanOwned(path.join(root, 'versions', id));await fs.unlink(path.join(root, id + '.request.json')).catch(() => {});await fs.unlink(journal);
                    previous.status = 'cancelled';previous.finishedAt = now();progress('Interrupted voice preparation cleared. A new online repair needs a new checkbox click.');
                })().catch(error => progress('Interrupted preparation could not be cleared: ' + error.message));
            } else controller.abort();
            progress('Cancelling owned voice preparation...');return snapshot();
        },
        log: () => log, active: () => activeRuntime(root) };
}
module.exports = { createVoiceMaintenance, activeRuntime, runCommand, offlineEnv };
