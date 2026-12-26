const fs = require('node:fs');
const path = require('node:path');
const { redact } = require('../diagnostic-logs.cjs');

// Preserve the original Win32 error before cleanup's AggregateError summary.
// Recursion and text limits also bound malformed or cyclic SDK error chains.
function errorDetails(error) {
    const seen = new Set(), parts = [];
    function visit(value, depth) {
        if (!value || seen.has(value) || depth > 4 || parts.length >= 12) return;
        seen.add(value);parts.push(String(value.message || value).slice(0, 1200));
        if (value.cause) visit(value.cause, depth + 1);
        if (Array.isArray(value.errors)) for (const child of value.errors) visit(child, depth + 1);
    }
    visit(error, 0);return redact(parts.join(' | ')).slice(0, 6000);
}
function writeConsoleState(file, value) {
    if (!file) return;
    const temporary = file + '.' + process.pid + '.tmp';
    const data = JSON.stringify({ version: 1, pid: process.pid, ...value });
    if (Buffer.byteLength(data) > 64 * 1024) throw Error('Console diagnostics exceeded their limit.');
    try { fs.writeFileSync(temporary, data, { flag: 'wx' });fs.renameSync(temporary, file); }
    finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}

// Status grants no authority: accept only the owned runtime PID, workspace and
// subsets of configured roots. The private file survives warm turns, not restart.
function readConsoleState(file, pid, workspace, requested) {
    if (!file) return null;
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null;throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024) throw Error('Invalid console status file.');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const key = name => path.resolve(name).toLowerCase(), roots = new Set(requested.map(key));
    const valid = names => Array.isArray(names) && names.length <= 16 && names.every(name => typeof name === 'string' && roots.has(key(name)));
    if (state.version !== 1 || state.pid !== pid || state.workspace !== workspace ||
        !['ready', 'recovering', 'degraded', 'blocked', 'closed'].includes(state.state) ||
        !valid(state.requestedAdditionalWritableRoots) || new Set(state.requestedAdditionalWritableRoots.map(key)).size !== roots.size ||
        !valid(state.effectiveAdditionalWritableRoots) || !Array.isArray(state.unavailableWritableRoots) || state.unavailableWritableRoots.length > 16 ||
        state.unavailableWritableRoots.some(item => !item || typeof item.path !== 'string' || !roots.has(key(item.path)) || typeof item.reason !== 'string' || item.reason.length > 6000) ||
        (state.cleanupWarnings !== undefined && (!Array.isArray(state.cleanupWarnings) || state.cleanupWarnings.length > 20 || state.cleanupWarnings.some(item => typeof item !== 'string' || item.length > 6000))))
        throw Error('Console status does not match the active runtime policy.');
    return state;
}
module.exports = { errorDetails, writeConsoleState, readConsoleState };
