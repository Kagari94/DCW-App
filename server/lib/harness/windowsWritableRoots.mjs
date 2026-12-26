import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import consoleState from './consoleState.js';
import { withPythonPrivateDirectories } from './pythonPrivateDirectories.mjs';

function physical(directory) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Writable roots require absolute physical folders.');
    for (let current = path.resolve(directory); ; current = path.dirname(current)) {
        if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Writable roots cannot contain junctions or symlinks.');
        if (path.dirname(current) === current) break;
    }
    const resolved = fs.realpathSync(directory), stat = fs.statSync(resolved, { bigint: true });
    if (!stat.isDirectory()) throw new Error('A writable root is not a directory.');
    return { path: resolved, key: resolved.toLowerCase(), identity: `${stat.dev}:${stat.ino}` };
}

// The pinned SDK's restricted runner stays authoritative. Failed extra roots
// are omitted only from later fresh capabilities; no command is replayed here.
export function installWindowsWritableRoots(ctx, { AclWriteGrant, workspaceWriteSid }, { report = () => {}, warn = text => console.error(text) } = {}) {
    const provider = ctx.sandbox, original = provider.windowsAclRunnerArgv;
    if (typeof original !== 'function') throw new Error('This pinned Harness Windows sandbox adapter is incompatible with the installed runtime.');
    const grants = new Map(), unavailable = new Map(), failed = new Map(), directories = new Set();
    const epoch = crypto.randomUUID();
    const notify = text => { try { warn(text); } catch { /* Logging must not replace the original failure or completed output. */ } };
    let lastState;
    const publish = state => { lastState = state;report(state); };
    const wrapped = function (policy) {
        if (policy.mode !== 'workspace-write')
            return original.call(this, policy);
        if (!policy.additionalWritableRoots?.length)
            return withPythonPrivateDirectories(original.call(this, policy), [physical(policy.workspaceRoot).path]);
        if (!policy.sessionId) throw new Error('Extra writable folders require an owned Harness session.');
        const main = physical(policy.workspaceRoot);
        const extras = [...new Map(policy.additionalWritableRoots.map(physical).filter(item => item.key !== main.key)
            .map(item => [item.key, item])).values()].sort((a, b) => a.key.localeCompare(b.key));
        const blocked = extras.filter(root => unavailable.has(root.key + ':' + root.identity));
        const roots = [main, ...extras.filter(root => !blocked.includes(root))];
        const base = { workspace: policy.workspaceRoot, requestedAdditionalWritableRoots: policy.additionalWritableRoots,
            unavailableWritableRoots: blocked.map(root => unavailable.get(root.key + ':' + root.identity)), cleanupWarnings: lastState?.cleanupWarnings || [] };
        // Runtime and physical root-set identity isolate failed/retired SIDs.
        // Even failed revocation cannot put that SID in a later restricted token.
        const fingerprint = crypto.createHash('sha256').update(JSON.stringify([epoch, roots.map(r => [r.key, r.identity])])).digest('hex');
        if (failed.has(fingerprint)) throw failed.get(fingerprint);
        const home = physical(process.env.DSH_HOME).path;
        const parent = path.join(home, 'companion-root-sets');
        try { fs.mkdirSync(parent); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        physical(parent);
        const directory = path.join(parent, fingerprint);
        try { fs.mkdirSync(directory);directories.add(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        physical(directory);
        if (!grants.has(fingerprint)) {
            let grant, current = main;
            try {
                grant = AclWriteGrant.create(workspaceWriteSid(directory));
                for (const root of roots) { current = root;grant.add(root.path); }
                grants.set(fingerprint, grant);
            } catch (error) {
                const originalDetail = consoleState.errorDetails(error);
                let cleanup = '';
                try { grant?.dispose(); } catch (cleanupError) { cleanup = consoleState.errorDetails(cleanupError); }
                const reason = `Windows ACL grant failed for ${current.path}: ${originalDetail}`.slice(0, 6000);
                if (current !== main) unavailable.set(current.key + ':' + current.identity, { path: current.path, reason });
                const failure = new Error(reason + '. Command did not start.' + (current !== main
                    ? ' This extra folder is unavailable for this runtime; later commands can use a fresh capability for healthy roots. Restart the backend after repairing permissions to retry it.'
                    : ' The main workspace is unavailable; repair its permissions before retrying.') + (cleanup ? ' Cleanup also failed: ' + cleanup : ''), { cause: error });
                failed.set(fingerprint, failure);
                try { publish({ ...base, state: current === main ? 'blocked' : 'recovering', effectiveAdditionalWritableRoots: [],
                    unavailableWritableRoots: extras.map(root => unavailable.get(root.key + ':' + root.identity)).filter(Boolean),
                    cleanupWarnings: [...base.cleanupWarnings, ...(cleanup ? [cleanup] : [])].slice(-20) }); }
                catch (statusError) { failure.message += ' Console status reporting also failed: ' + consoleState.errorDetails(statusError); }
                notify(failure.message);throw failure;
            }
        }
        // The private empty identity directory selects the set-specific SID.
        // The upstream runner receives that SID plus its ordinary session temp
        // SID; actual root grants above are revocable on runtime disposal.
        let argv;
        try { argv = original.call(this, { ...policy, workspaceRoot: directory, additionalWritableRoots: undefined }); }
        catch (error) {
            const failure = new Error('Windows sandbox runner setup failed; command did not start: ' + consoleState.errorDetails(error), { cause: error });
            failed.set(fingerprint, failure);
            try { publish({ ...base, state: 'blocked', effectiveAdditionalWritableRoots: [] }); }
            catch (statusError) { failure.message += ' Console status reporting also failed: ' + consoleState.errorDetails(statusError); }
            throw failure;
        }
        publish({ ...base, state: blocked.length ? 'degraded' : 'ready', effectiveAdditionalWritableRoots: roots.slice(1).map(root => root.path) });
        return withPythonPrivateDirectories(argv, roots.map(root => root.path));
    };
    provider.windowsAclRunnerArgv = wrapped;
    ctx.effect(() => () => {
        if (provider.windowsAclRunnerArgv === wrapped) provider.windowsAclRunnerArgv = original;
        const errors = [];
        for (const grant of grants.values()) try { grant.dispose(); } catch (error) { errors.push(consoleState.errorDetails(error)); }
        grants.clear();
        // Teardown retains completed command results, while failed revocations
        // remain visible. New runtimes cannot mint any of these retired SIDs.
        if (errors.length) notify('Additional writable folder cleanup failed: ' + errors.join(' | '));
        if (lastState) try { publish({ ...lastState, state: 'closed', effectiveAdditionalWritableRoots: [],
            cleanupWarnings: [...(lastState.cleanupWarnings || []), ...errors].slice(-20) }); } catch (error) { notify(consoleState.errorDetails(error)); }
        for (const directory of directories) try { fs.rmdirSync(directory); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) notify('Console identity directory cleanup: ' + error.message); }
    });
}
