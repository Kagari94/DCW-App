const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DEFAULT_ROOT } = require('./workspace');

// Runtime security objects must inherit this host account's permissions, not
// those of a copied backend folder. Non-production roots keep tests isolated.
function runtimeLocation(root, { platform = process.platform, productionRoot = DEFAULT_ROOT,
    localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'),
    hostIdentity = [os.hostname(), os.homedir(), process.env.USERDOMAIN || '', process.env.USERNAME || ''].join('\0') } = {}) {
    if (platform !== 'win32' || path.resolve(root) !== path.resolve(productionRoot)) return path.join(root, 'runtime-local');
    const host = crypto.createHash('sha256').update(hostIdentity).digest('hex').slice(0, 20);
    return path.join(localAppData, 'DesktopCompanion', 'AutomationRuntime', host);
}
module.exports = { runtimeLocation };
