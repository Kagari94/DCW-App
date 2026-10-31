const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { validateConversationId } = require('../../conversations');

const DEFAULT_ROOT = path.resolve(__dirname, '../../data/harness-prototype');

// Windows confinement needs an owned directory with ACL-management rights,
// which a copied install folder may not provide despite ordinary write access.
// Keep new scratch workspaces under this user on this host; fixture roots stay
// isolated. Existing conversation files are copied without old NTFS descriptors.
function workspaceLocation(root, conversationId, { platform = process.platform,
    productionRoot = DEFAULT_ROOT,
    localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    hostIdentity = [os.hostname(), os.homedir(), process.env.USERDOMAIN || '', process.env.USERNAME || ''].join('\0') } = {}) {
    if (conversationId !== undefined) validateConversationId(conversationId);
    const parts = conversationId ? ['workspaces', conversationId] : ['workspace'];
    const legacy = path.join(root, ...parts);
    if (platform !== 'win32' || path.resolve(root) !== path.resolve(productionRoot)) return { directory: legacy, legacy };
    const host = crypto.createHash('sha256').update(hostIdentity).digest('hex').slice(0, 20);
    return { directory: path.join(localAppData, 'DesktopCompanion', 'AutomationWorkspaces', host, ...parts), legacy };
}

function prepareWorkspace(root, conversationId, safeDirectory, environment) {
    const { directory, legacy } = workspaceLocation(root, conversationId, environment);
    if (directory === legacy || fs.existsSync(directory) || !fs.existsSync(legacy)) return safeDirectory(directory);
    safeDirectory(legacy); // Reject junction ancestors before copying any data.
    const parent = safeDirectory(path.dirname(directory));
    const stage = path.join(parent, '.workspace-migration-' + crypto.randomUUID());
    safeDirectory(stage);
    let count = 0, bytes = 0;
    function copy(source, destination, depth = 0) {
        if (depth > 20) throw new Error('Automation workspace migration exceeds 20 directory levels. Original files were preserved.');
        for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
            const from = path.join(source, entry.name), to = path.join(destination, entry.name);
            const stat = fs.lstatSync(from);
            if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1))
                throw new Error('Automation workspace migration refuses linked files. Original files were preserved.');
            if (++count > 10000 || (bytes += stat.isFile() ? stat.size : 0) > 256 * 1024 * 1024)
                throw new Error('Automation workspace migration exceeds 10,000 entries or 256 MiB. Original files were preserved.');
            if (stat.isDirectory()) { fs.mkdirSync(to); copy(from, to, depth + 1); }
            else if (stat.isFile()) {
                fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
                const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
                if (hash(from) !== hash(to)) throw new Error('Automation workspace migration readback failed. Original files were preserved.');
            } else throw new Error('Automation workspace migration requires ordinary files and directories.');
        }
    }
    try { copy(legacy, stage); fs.renameSync(stage, directory); }
    catch (error) {
        // Keep a partial copy for inspection; never delete or overwrite originals.
        throw new Error('Automation could not prepare a host-owned workspace: ' + error.message);
    }
    return safeDirectory(directory);
}
module.exports = { DEFAULT_ROOT, workspaceLocation, prepareWorkspace };
