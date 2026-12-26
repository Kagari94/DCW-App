const fs = require('node:fs');
const path = require('node:path');

const WORKSPACE_ACCESS = Object.freeze({ mode: 'workspace', ask: true });
const policyFile = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'DesktopCompanion', 'AutomationPolicy', 'ConsoleAccess.json') : null;

// Only the native desktop writes this per-account file. API request bodies and
// generated Harness profiles cannot select a broader console access mode.
function readConsoleAccess(file) {
    if (!file || !path.isAbsolute(file)) return WORKSPACE_ACCESS;
    try {
        for (let current = path.dirname(file); ; current = path.dirname(current)) {
            if (!fs.lstatSync(current).isDirectory()) return WORKSPACE_ACCESS;
            if (path.dirname(current) === current) break;
        }
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512) return WORKSPACE_ACCESS;
        const record = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (record.version === 1 && record.mode === 'full' && typeof record.ask === 'boolean')
            return { mode: 'full', ask: record.ask };
    } catch { /* Missing or damaged policy leaves the console confined. */ }
    return WORKSPACE_ACCESS;
}

function contains(parent, child) {
    const relative = path.relative(parent, child);
    return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

module.exports = { policyFile, readConsoleAccess, contains };
