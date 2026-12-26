const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createGzip, createGunzip } = require('node:zlib');
const { once } = require('node:events');

const LIMITS = { files: 60000, bytes: 8 * 1024 ** 3, manifest: 12 * 1024 ** 2 };
const sha = async file => { const hash = createHash('sha256');for await (const chunk of createReadStream(file)) hash.update(chunk);return hash.digest('hex'); };
function relative(name) {
    if (typeof name !== 'string' || name.length > 240 || !name || /[\\:\x00-\x1f<>"|?*]/.test(name) || name.startsWith('/') ||
        name.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) throw Error('Invalid voice-pack path.');
    return name;
}
async function inventory(root, signal) {
    const files = [];let bytes = 0;
    async function walk(folder) {
        for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
            signal?.throwIfAborted();const file = path.join(folder, entry.name), stat = await fs.lstat(file);
            if (stat.isSymbolicLink()) throw Error('Redirected voice-pack files are not supported.');
            if (stat.isDirectory()) await walk(file);
            else if (stat.isFile()) {
                const name = relative(path.relative(root, file).split(path.sep).join('/'));
                bytes += stat.size;if (bytes > LIMITS.bytes || files.length >= LIMITS.files) throw Error('Voice pack exceeds its size/file limit.');
                files.push({ path: name, bytes: stat.size, sha256: await sha(file) });
            }
        }
    }
    await walk(root);files.sort((a, b) => a.path.localeCompare(b.path));return { files, bytes };
}
async function write(stream, chunk) { if (!stream.write(chunk)) await once(stream, 'drain'); }
// A small versioned gzip container needs no new archive dependency. The bounded
// manifest precedes ordered file payloads; every byte is hashed on extraction.
async function exportPack(root, destination, { signal, progress = () => {} } = {}) {
    if (path.extname(destination).toLowerCase() !== '.dcavoice') throw Error('Use a .dcavoice filename.');
    const list = await inventory(root, signal);
    const manifest = { format: 'DCA-VoicePack', version: 1, platform: process.platform, arch: process.arch, ...list };
    const header = Buffer.from(JSON.stringify(manifest) + '\n');if (header.length > LIMITS.manifest) throw Error('Voice manifest is too large.');
    signal?.throwIfAborted();
    const handle = await fs.open(destination, 'wx');
    const output = handle.createWriteStream(), gzip = createGzip({ level: 1 });
    const complete = new Promise((resolve, reject) => { output.once('finish', resolve);output.once('error', reject);gzip.once('error', reject); });
    complete.catch(() => {});output.once('error', error => gzip.destroy(error));gzip.pipe(output);
    const abort = () => { gzip.destroy(signal.reason);output.destroy(signal.reason); };signal?.addEventListener('abort', abort, { once: true });
    try {
        await write(gzip, header);let count = 0;
        for (const item of list.files) {
            signal?.throwIfAborted();const hash = createHash('sha256');let size = 0;
            for await (const chunk of createReadStream(path.join(root, item.path))) { signal?.throwIfAborted();hash.update(chunk);size += chunk.length;await write(gzip, chunk); }
            if (size !== item.bytes || hash.digest('hex') !== item.sha256) throw Error('A voice file changed during export.');
            if (++count % 100 === 0) progress(`Exporting voice pack: ${count}/${list.files.length} files.`);
        }
        gzip.end();await complete;return { bytes: (await fs.stat(destination)).size, files: list.files.length };
    } catch (error) { gzip.destroy();output.destroy();await fs.unlink(destination).catch(() => {});throw error; }
    finally { signal?.removeEventListener('abort', abort); }
}
async function importPack(source, root, { signal, progress = () => {} } = {}) {
    const input = createReadStream(source), gzip = createGunzip();input.pipe(gzip);
    const onError = error => gzip.destroy(error);input.on('error', onError);
    const abort = () => { input.destroy(signal.reason);gzip.destroy(signal.reason); };signal?.addEventListener('abort', abort, { once: true });
    const iterator = gzip[Symbol.asyncIterator]();let buffer = Buffer.alloc(0);
    async function more() { signal?.throwIfAborted();const item = await iterator.next();if (item.done) return false;buffer = buffer.length ? Buffer.concat([buffer, item.value]) : item.value;return true; }
    try {
        while (buffer.indexOf(10) < 0) { if (buffer.length > LIMITS.manifest || !await more()) throw Error('Voice pack has no valid manifest.'); }
        const at = buffer.indexOf(10);if (at > LIMITS.manifest) throw Error('Voice manifest is too large.');
        const manifest = JSON.parse(buffer.subarray(0, at).toString('utf8'));buffer = buffer.subarray(at + 1);
        if (manifest.format !== 'DCA-VoicePack' || manifest.version !== 1 || manifest.platform !== process.platform || manifest.arch !== process.arch ||
            !Array.isArray(manifest.files) || manifest.files.length > LIMITS.files) throw Error('This voice pack is invalid or made for another OS/architecture.');
        const names = new Set();let total = 0;
        for (const item of manifest.files) {
            relative(item.path);const key = item.path.toLowerCase();
            if (names.has(key) || !Number.isSafeInteger(item.bytes) || item.bytes < 0 || !/^[a-f0-9]{64}$/.test(item.sha256)) throw Error('Invalid or duplicate voice-pack member.');
            names.add(key);total += item.bytes;if (total > LIMITS.bytes) throw Error('Voice pack exceeds 8 GiB.');
        }
        if (!names.has('python/python.exe') && process.platform === 'win32') throw Error('Offline pack is missing its Python runtime.');
        await fs.mkdir(root, { recursive: false });let count = 0;
        for (const item of manifest.files) {
            signal?.throwIfAborted();const file = path.join(root, item.path);await fs.mkdir(path.dirname(file), { recursive: true });
            const handle = await fs.open(file, 'wx'), hash = createHash('sha256');let remaining = item.bytes;
            try {
                while (remaining) {
                    if (!buffer.length && !await more()) throw Error('Voice pack is truncated.');
                    const chunk = buffer.subarray(0, Math.min(buffer.length, remaining));await handle.writeFile(chunk);hash.update(chunk);remaining -= chunk.length;buffer = buffer.subarray(chunk.length);
                }
            } finally { await handle.close(); }
            if (hash.digest('hex') !== item.sha256) throw Error('Voice-pack checksum failed: ' + item.path);
            if (++count % 100 === 0) progress(`Restoring voice pack: ${count}/${manifest.files.length} files.`);
        }
        if (buffer.length || await more()) throw Error('Unexpected bytes after voice-pack payload.');
        return { bytes: total, files: manifest.files.length };
    } finally { signal?.removeEventListener('abort', abort);input.destroy();gzip.destroy(); }
}
module.exports = { exportPack, importPack, inventory, sha, LIMITS };
