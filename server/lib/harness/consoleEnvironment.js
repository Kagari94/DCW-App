const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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

function consoleEnvironment(workspace) {
    const shell = resolvePowerShell();
    let writable = false, reason;
    const probe = path.join(workspace, '.companion-write-probe-' + crypto.randomUUID());
    try {
        fs.writeFileSync(probe, 'probe', { flag: 'wx' });
        writable = fs.readFileSync(probe, 'utf8') === 'probe';
    } catch (error) { reason = error.code || 'write_probe_failed'; }
    finally { try { fs.unlinkSync(probe); } catch (error) { if (error.code !== 'ENOENT') reason = error.code; } }
    return { platform: process.platform, workspace, backendCanWriteWorkspace: writable,
        ...(process.platform === 'win32' ? { powerShell: { available: !!shell, executable: shell } } : {}),
        ...(reason ? { workspaceError: reason } : {}),
        note: 'This checks host setup, not restricted-token execution. Console approval allows the exact command; it does not grant administrator rights or writes outside this workspace. A shell sandbox denial needs diagnosis, not another approval.' };
}
const definition = { type: 'function', function: { name: 'get_console_environment',
    description: 'Diagnose PowerShell setup or denied console access on this PC. Returns the current workspace, locally resolved shell and a workspace write probe. Does not grant permissions or execute commands.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } } };
module.exports = { resolvePowerShell, consoleEnvironment, definition };
