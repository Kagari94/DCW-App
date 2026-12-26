const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);

// Resolve against this host every time; an exported profile must never pin the
// previous PC's shell path. Match the pinned runtime's PowerShell 7/5.1 order.
function resolvePowerShell(env = process.env, platform = process.platform) {
    if (platform !== 'win32') return null;
    const get = name => Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    const candidates = [path.win32.join(get('ProgramFiles') || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
        ...(get('PATH') || '').split(';').filter(Boolean).map(entry => path.win32.join(entry.trim().replace(/^"|"$/g, ''), 'pwsh.exe')),
        path.win32.join(get('SystemRoot') || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')];
    return candidates.find(candidate => { try { return fs.statSync(candidate).isFile(); } catch { return false; } }) || null;
}

function consoleEnvironment(workspace, additionalWritableRoots = []) {
    const shell = resolvePowerShell();
    let writable = false, reason;
    const probe = path.join(workspace, '.companion-write-probe-' + crypto.randomUUID());
    try {
        fs.writeFileSync(probe, 'probe', { flag: 'wx' });
        writable = fs.readFileSync(probe, 'utf8') === 'probe';
    } catch (error) { reason = error.code || 'write_probe_failed'; }
    finally { try { fs.unlinkSync(probe); } catch (error) { if (error.code !== 'ENOENT') reason = error.code; } }
    return { platform: process.platform, workspace, additionalWritableRoots, backendCanWriteWorkspace: writable,
        ...(process.platform === 'win32' ? { powerShell: { available: !!shell, executable: shell },
            pythonTemporaryDirectories: 'Automatic compatibility in confined workspace-write Python. -I/-E/-S, overridden PYTHONPATH and embedded interpreters may bypass it; diagnose those cases rather than broadening folder access.' } : {}),
        ...(reason ? { workspaceError: reason } : {}),
        note: 'This checks host setup, not restricted-token execution. Console approval allows the exact command; it does not grant administrator rights or writes outside this workspace' +
            (additionalWritableRoots.length ? ' and its explicitly configured additional folders' : '') + '. A shell sandbox denial needs diagnosis, not another approval.' };
}

function diagnosticPath(value, roots) {
    if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value)) throw Error('inspectPath must be an absolute path within the configured roots.');
    for (let current = path.resolve(value); ; current = path.dirname(current)) {
        if (fs.lstatSync(current).isSymbolicLink()) throw Error('ACL inspection refuses symlinks and junctions.');
        if (path.dirname(current) === current) break;
    }
    const physical = fs.realpathSync(value);
    if (!roots.some(root => { const relative = path.relative(fs.realpathSync(root), physical);return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)); }))
        throw Error('inspectPath is outside the configured workspace and extra folders.');
    return physical;
}

// Runs a fixed read-only host helper, outside the broken shell sandbox. This
// reports narrowly requested rights, not permission changes or a recursive scan.
async function diagnoseConsoleEnvironment(workspace, roots = [], state = null, args = {}) {
    const result = { ...consoleEnvironment(workspace, roots), ...(state ? { consolePolicy: state } : {}) };
    const paths = [...new Set([workspace, ...roots, ...(args?.inspectPath ? [diagnosticPath(args.inspectPath, [workspace, ...roots])] : [])])];
    if (process.platform !== 'win32') return result;
    const shell = resolvePowerShell();
    if (!shell) return { ...result, aclInspectionError: 'PowerShell is unavailable for the fixed read-only diagnostic.' };
    try {
        // Process-only policy for this fixed shipped helper, as with the server
        // process helpers. No machine/user execution-policy setting is changed.
        const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'consoleAcl.ps1'),
            '-RequestBase64', Buffer.from(JSON.stringify(paths)).toString('base64')], { windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024 });
        result.windowsAcl = JSON.parse(stdout.replace(/^\uFEFF/, ''));
        result.windowsAcl.note = 'These host access checks do not prove that every descendant inherits the capability or that the full restricted runner can start. Inspect a specific failing child with inspectPath; no ownership, DACL or inheritance was changed.';
    } catch (error) { result.aclInspectionError = String(error.message).slice(0, 1500); }
    return result;
}
const definition = { type: 'function', function: { name: 'get_console_environment',
    description: 'Diagnose PowerShell setup, actual account and Windows folder ACL access without a working agent shell. Returns configured/effective roots and grant failures. Optionally inspect one descendant; no recursive scan, permission repair or user command execution.',
    parameters: { type: 'object', properties: { inspectPath: { type: 'string', maxLength: 4096, description: 'Optional absolute failing file/folder within the workspace or configured extra roots.' } }, additionalProperties: false } } };
module.exports = { resolvePowerShell, consoleEnvironment, diagnoseConsoleEnvironment, diagnosticPath, definition };
