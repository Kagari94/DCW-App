const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE = 'writable-roots.json';
const MAX_BYTES = 64 * 1024;

function readJson(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_BYTES)
        throw new Error('Automation writable-root settings must be an ordinary JSON file under 64 KiB.');
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function validate(value) {
    if (!value || Array.isArray(value) || value.version !== 1 ||
        Object.keys(value).some(key => !['version', 'additionalWritableRoots'].includes(key)) ||
        !Array.isArray(value.additionalWritableRoots) || value.additionalWritableRoots.length > 16)
        throw new Error('Use {"version":1,"additionalWritableRoots":["absolute folder path"]}, with at most 16 folders.');
    const roots = new Map();
    for (const directory of value.additionalWritableRoots) {
        if (typeof directory !== 'string' || !directory || directory.length > 4096 ||
            /[\x00-\x1f]/.test(directory) || !path.isAbsolute(directory) ||
            directory.split(/[\\/]/).some(part => part === '.' || part === '..'))
            throw new Error('Additional writable folders must be absolute paths on this PC.');
        // These grants are operator-selected physical folders, not paths that a
        // symlink/junction can redirect or a missing path can silently create.
        for (let current = path.resolve(directory); ; current = path.dirname(current)) {
            if (fs.lstatSync(current).isSymbolicLink())
                throw new Error('Additional writable folders cannot contain symlinks or junctions.');
            if (path.dirname(current) === current) break;
        }
        if (!fs.statSync(directory).isDirectory()) throw new Error('An additional writable path is not a directory.');
        const physical = fs.realpathSync(directory);
        roots.set(process.platform === 'win32' ? physical.toLowerCase() : physical, physical);
    }
    return [...roots.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
}

function loadWritableRoots(root) {
    const file = path.join(root, FILE);
    try {
        if (!fs.existsSync(file)) {
            // Preserve explicit edits from the old generated file once. Never
            // copy gateway URLs, credentials, tool switches or sandbox modes.
            let additionalWritableRoots = [];
            const generated = path.join(root, 'profile.json');
            if (fs.existsSync(generated)) {
                const profile = readJson(generated);
                const edited = Array.isArray(profile) && profile.find(row => row.id === 'sandbox-policy')?.config;
                if (edited && Object.hasOwn(edited, 'additionalWritableRoots'))
                    additionalWritableRoots = edited.additionalWritableRoots;
            }
            const migrated = validate({ version: 1, additionalWritableRoots });
            try {
                fs.writeFileSync(file, JSON.stringify({ version: 1, additionalWritableRoots: migrated }, null, 2) + '\n', { flag: 'wx' });
            } catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        return Object.freeze(validate(readJson(file)));
    } catch (error) {
        throw Object.assign(new Error(`Cannot load automation writable folders from ${file}: ${error.message}. The file was not reset.`), { status: 400 });
    }
}

// The settings page must remain usable when a folder disappeared or operator
// JSON is malformed. Reading this view never repairs or resets the policy file.
function describeWritableRoots(root) {
    const file = path.join(root, FILE);let data;
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw Error('Root settings must be an ordinary file under 64 KiB.');
        data = fs.readFileSync(file);
    } catch (error) { if (error.code !== 'ENOENT') throw error;return { revision: 'missing', additionalWritableRoots: [], error: '', file }; }
    const revision = crypto.createHash('sha256').update(data).digest('hex');
    try {
        const value = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
        if (value.version !== 1 || !Array.isArray(value.additionalWritableRoots) || value.additionalWritableRoots.length > 16 || value.additionalWritableRoots.some(n => typeof n !== 'string' || n.length > 4096)) throw Error('Invalid writable-root settings schema.');
        return { revision, additionalWritableRoots: value.additionalWritableRoots, error: '', file };
    } catch (error) { return { revision, additionalWritableRoots: [], error: 'The existing file is invalid. A reviewed Save can replace it: ' + error.message, file }; }
}
module.exports = { FILE, loadWritableRoots, validate, describeWritableRoots };
