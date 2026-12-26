// Shared verbatim with Tools/Companion. This is diagnostic output only: never
// put job journals, model payloads or credentials under this retention root.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const CATEGORIES = new Set(['App', 'Backend', 'Voice', 'Harness', 'Imports', 'Installations', 'Environment']);
const LIMIT = 10 * 1024 ** 2, RETENTION = 7 * 86400000, TOTAL = 100 * 1024 ** 2;
const secrets = new Set(), instances = new Map();
const argument = name => { const i = process.argv.indexOf(name);return i < 0 ? undefined : process.argv[i + 1]; };
function rootPath() {
    const chosen = process.env.COMPANION_LOG_ROOT || argument('--companion-log-root');
    if (chosen && !path.isAbsolute(chosen)) throw Error('COMPANION_LOG_ROOT must be an absolute folder.');
    return path.resolve(chosen || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DesktopCompanion', 'Logs'));
}
function registerSecret(value) { if (typeof value === 'string' && value.length >= 4 && value.length <= 8192) secrets.add(value); }
function redact(value) {
    let text = String(value);
    for (const secret of secrets) text = text.split(secret).join('[redacted]');
    return text.replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer [redacted]')
        .replace(/((?:authorization|x-app-token|api[_-]?key|access[_-]?token|password|secret)["']?\s*[:=]\s*["']?)[^\s"',}\r\n]+/gi, '$1[redacted]')
        .replace(/\bsk-[a-z0-9_-]{8,}/gi, '[redacted]')
        .replace(/https?:\/\/[^\s"'<>]+/gi, value => {
            try { const u = new URL(value);u.username = '';u.password = '';if (u.search) u.search = '?[redacted]';return u.href; } catch { return value; }
        });
}
function physical(directory) {
    for (let current = path.resolve(directory); ; current = path.dirname(current)) {
        try { if (fs.lstatSync(current).isSymbolicLink()) throw Error('Diagnostic folders cannot use junctions or symlinks: ' + current); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (path.dirname(current) === current) break;
    }
    fs.mkdirSync(directory, { recursive: true });
}
const leaf = value => {
    const text = String(value);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(text) || text === '.' || text === '..') throw Error('Invalid diagnostic file or job identifier.');
    return text;
};
function createLogs(root = rootPath(), { limitBytes = LIMIT, retentionMs = RETENTION, totalBytes = TOTAL, now = Date.now } = {}) {
    if (!path.isAbsolute(root)) throw Error('Log root must be absolute.');
    root = path.resolve(root);physical(root);
    const active = new Set(), writers = new Set(), events = new Map();
    const activeDir = path.join(root, '.active');physical(activeDir);
    const lease = path.join(activeDir, process.pid + '-node-' + crypto.randomUUID() + '.json');
    let closed = false, lastPrune = 0;
    function folder(category, id) {
        if (!CATEGORIES.has(category)) throw Error('Unknown diagnostic category.');
        const directory = path.join(root, category, ...(id ? [leaf(id)] : []));physical(directory);return directory;
    }
    function file(category, name, id) { return path.join(folder(category, id), leaf(name)); }
    function saveLease() {
        if (closed) return;
        const temporary = lease + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, files: [...active] }));fs.renameSync(temporary, lease);
    }
    function claim(filename) {
        const relative = path.relative(root, filename);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Log is outside its diagnostic root.');
        active.add(relative);saveLease();
        return () => { active.delete(relative);saveLease(); };
    }
    // Completed-log retention is shared across processes. Live PID leases win
    // over age/size; uncertain/malformed ownership defers cleanup rather than
    // deleting a writer's file. Authoritative state is never scanned.
    function prune(force = false) {
        if (!force && now() - lastPrune < 15 * 60000) return { deferred: true };
        lastPrune = now();const protectedFiles = new Set();
        for (const name of fs.readdirSync(activeDir)) {
            if (!name.endsWith('.json')) continue;
            const leaseFile = path.join(activeDir, name);
            try {
                const stat = fs.lstatSync(leaseFile);
                if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) return { deferred: true };
                const data = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
                if (!Number.isInteger(data.pid) || data.pid <= 0 || !Array.isArray(data.files)) return { deferred: true };
                let alive = true;
                try { process.kill(data.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
                if (!alive) { fs.unlinkSync(leaseFile);continue; }
                for (const relative of data.files) {
                    if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) return { deferred: true };
                    protectedFiles.add(path.resolve(root, relative).toLowerCase());
                }
            } catch { return { deferred: true }; }
        }
        const files = [];
        function walk(directory) {
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
                const target = path.join(directory, entry.name);
                if (entry.isSymbolicLink()) continue;
                if (entry.isDirectory()) walk(target);
                else if (/\.(?:log(?:\.[123])?|json|txt)$/i.test(entry.name)) {
                    const stat = fs.lstatSync(target);
                    if (stat.isFile() && stat.nlink === 1) files.push({ file: target, bytes: stat.size, at: stat.mtimeMs });
                }
            }
        }
        for (const category of CATEGORIES) { const directory = path.join(root, category);if (fs.existsSync(directory)) { if (fs.lstatSync(directory).isSymbolicLink()) continue;walk(directory); } }
        let bytes = files.reduce((sum, item) => sum + item.bytes, 0), removed = 0;
        for (const item of files.sort((a, b) => a.at - b.at)) {
            if (protectedFiles.has(item.file.toLowerCase()) || (now() - item.at <= retentionMs && bytes <= totalBytes)) continue;
            // Recheck immediately; a replacement/link is not the old log.
            const stat = fs.lstatSync(item.file);
            if (stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== item.bytes || stat.mtimeMs !== item.at) continue;
            try { fs.unlinkSync(item.file);bytes -= item.bytes;removed++; } catch { /* A live native tool can also hold a non-shareable handle. */ }
        }
        return { removed, bytes };
    }
    function open(category, label, id, target) {
        const filename = target || file(category, new Date(now()).toISOString().replace(/[:.]/g, '-') + '-' + process.pid + '-' + leaf(label).slice(0, 80) + '-' + crypto.randomUUID().slice(0, 8) + '.log', id);
        if (target) { const relative = path.relative(root, target);if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Diagnostic output is outside the log root.');physical(path.dirname(target)); }
        const releases = [filename, filename + '.1', filename + '.2', filename + '.3'].map(claim);
        let pending = '', ended = false;
        function append(text) {
            let bytes = Buffer.from(redact(text));
            if (bytes.length > limitBytes) bytes = Buffer.concat([Buffer.from('[Oversized diagnostic line truncated]\n'), bytes.subarray(-Math.max(0, limitBytes - 100))]);
            const size = fs.existsSync(filename) ? fs.statSync(filename).size : 0;
            if (size + bytes.length > limitBytes) {
                for (let n = 3; n >= 1; n--) {
                    const from = n === 1 ? filename : filename + '.' + (n - 1), to = filename + '.' + n;
                    if (fs.existsSync(to)) fs.unlinkSync(to);
                    if (fs.existsSync(from)) fs.renameSync(from, to);
                }
            }
            fs.appendFileSync(filename, bytes);
        }
        const writer = { path: filename,
            write(text) {
                if (ended) return;
                pending += String(text);
                let at;
                while ((at = pending.indexOf('\n')) >= 0) { append(pending.slice(0, at + 1));pending = pending.slice(at + 1); }
                if (pending.length > 65536) { append('[Oversized unterminated diagnostic line omitted]\n');pending = ''; }
            },
            close() { if (ended) return;ended = true;if (pending) append(pending + '\n');for (const release of releases) release();writers.delete(writer); },
        };
        writers.add(writer);writer.write('Started: ' + new Date(now()).toISOString() + '\n');return writer;
    }
    function event(category, text, id) {
        const key = category + ':' + (id || '');
        if (!events.has(key)) events.set(key, open(category, 'events', id));
        events.get(key).write(new Date(now()).toISOString() + ' ' + String(text).slice(0, 32768) + '\n');
    }
    function finish(category, id) { const key = category + ':' + (id || '');events.get(key)?.close();events.delete(key); }
    function snapshot(category, name, text, id) {
        const filename = file(category, name, id), release = claim(filename), temporary = filename + '.' + process.pid + '.tmp';
        try { fs.writeFileSync(temporary, redact(String(text).slice(-262144)));fs.renameSync(temporary, filename); }
        finally { try { fs.unlinkSync(temporary); } catch {}release(); }
        return filename;
    }
    const adopted = new Map();
    function adopt(category, source, name = 'legacy-recent.log', id) {
        try {
            const stat = fs.lstatSync(source);if (!stat.isFile() || stat.isSymbolicLink()) return null;
            const signature = stat.size + ':' + stat.mtimeMs;
            if (adopted.get(source) === signature) return file(category, name, id);
            const fd = fs.openSync(source, 'r');let text;
            try { const size = Math.min(stat.size, 128 * 1024), data = Buffer.alloc(size);fs.readSync(fd, data, 0, size, stat.size - size);text = data.toString('utf8'); }
            finally { fs.closeSync(fd); }
            const output = snapshot(category, name, 'Recent legacy diagnostic; original retained: ' + source + '\nUpdated: ' + new Date(stat.mtimeMs).toISOString() + '\n' + text, id);
            adopted.set(source, signature);return output;
        } catch { return null; }
    }
    function adoptRecent(category, directory, id) {
        try {
            const relative = path.relative(root, directory);
            if (!relative || (!relative.startsWith('..') && !path.isAbsolute(relative))) return [];
            return fs.readdirSync(directory, { withFileTypes: true }).filter(item => item.isFile() && /\.log$/i.test(item.name))
                .map(item => ({ name: item.name, time: fs.statSync(path.join(directory, item.name)).mtimeMs }))
                .sort((a, b) => b.time - a.time).slice(0, 2)
                .map(item => adopt(category, path.join(directory, item.name), 'legacy-' + item.name.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 140), id)).filter(Boolean);
        } catch { return []; }
    }
    physical(root);
    for (const category of CATEGORIES) folder(category);
    const readme = path.join(root, 'README.txt');
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, 'Desktop Companion diagnostics\nApp / Backend / Voice / Harness / Imports / Installations / Environment\nCompleted logs: seven days, 100 MiB total. Active files are protected; active totals can exceed that cap.\nRotating writers retain up to three previous segments. Legacy tools can retain private state elsewhere; recent diagnostic output is adopted here.\nNo model/cache/job payload cleanup. Logs can contain private error snippets; review before sharing.\n', { flag: 'wx' });
    function close() {
        if (closed) return;
        for (const writer of [...writers]) writer.close();
        closed = true;try { fs.unlinkSync(lease); } catch {}
        process.removeListener('exit', close);
    }
    process.once('exit', close);
    function compact(filename) {
        const relative = path.relative(root, filename);if (relative.startsWith('..') || path.isAbsolute(relative)) return;
        const stat = fs.lstatSync(filename);if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= limitBytes) return;
        const fd = fs.openSync(filename, 'r'), header = Buffer.alloc(Math.min(4096, limitBytes / 4)), tail = Buffer.alloc(Math.max(0, limitBytes - header.length - 128));
        try { fs.readSync(fd, header, 0, header.length, 0);fs.readSync(fd, tail, 0, tail.length, stat.size - tail.length); } finally { fs.closeSync(fd); }
        const temporary = filename + '.compact-' + process.pid;
        fs.writeFileSync(temporary, Buffer.concat([header, Buffer.from('\n[Completed native log middle omitted by retention]\n'), tail]));fs.renameSync(temporary, filename);
    }
    return { root, folder, file, open, openAt: filename => open('Imports', 'stage', undefined, filename), event, finish, snapshot, adopt, adoptRecent, claim, compact, prune, close };
}
function getLogs(root = rootPath()) {
    const key = path.resolve(root);
    if (!instances.has(key)) instances.set(key, createLogs(key));
    return instances.get(key);
}
function captureBackend() {
    if (process[Symbol.for('companion.logs.captured')]) return getLogs();
    const logs = getLogs(), writer = logs.open('Backend', 'server');
    process.env.COMPANION_LOG_ROOT = logs.root;
    const bootstrap = argument('--companion-bootstrap-log');
    if (bootstrap) logs.claim(bootstrap);
    let bootstrapBytes = 0;
    function boot(text) {
        if (!bootstrap || bootstrapBytes >= 512 * 1024) return;
        const bytes = Buffer.from(redact(text));
        const bounded = bytes.subarray(0, 512 * 1024 - bootstrapBytes);
        try { fs.appendFileSync(bootstrap, bounded);bootstrapBytes += bounded.length; } catch { /* Primary output still goes to the rotating writer. */ }
    }
    boot('Backend runtime log: ' + writer.path + '\n');
    process[Symbol.for('companion.logs.captured')] = true;
    const quiet = process.argv.includes('--companion-no-console');
    for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
        const original = console[name].bind(console);
        // Error objects can contain Axios request headers and whole transcripts.
        // Keep their stack/code/cause, not the attached request/config payload.
        console[name] = (...values) => original(...values.map(value => value instanceof Error
            ? (value.stack || value.message) + (value.code ? '\nCode: ' + value.code : '') +
                (value.cause ? '\nCause: ' + (value.cause.code || '') + ' ' + value.cause.message : '') : value));
    }
    for (const [stream, label] of [[process.stdout, 'stdout'], [process.stderr, 'stderr']]) {
        const original = stream.write.bind(stream), decoder = new StringDecoder('utf8');let pending = '';
        stream.write = function (chunk, encoding, callback) {
            pending += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
            let at;
            while ((at = pending.indexOf('\n')) >= 0) {
                const clean = redact(pending.slice(0, at + 1));pending = pending.slice(at + 1);
                try { writer.write('[' + label + '] ' + clean); }
                catch (error) { original('[Diagnostic log write failed: ' + redact(error.message) + ']\n'); }
                if (!quiet) original(clean);
                if (label === 'stderr') boot(clean);
            }
            if (pending.length > 65536) { writer.write('[Oversized console line omitted]\n');pending = ''; }
            const done = typeof encoding === 'function' ? encoding : callback;
            if (done) queueMicrotask(done);return true;
        };
        process.prependOnceListener('exit', () => { if (pending) writer.write('[' + label + '] ' + redact(pending) + '\n'); });
    }
    // Terminate after synchronous redacted capture. Letting Node print its raw
    // fatal stack to an inherited bootstrap handle could expose an API key.
    process.once('uncaughtException', error => {
        const text = 'Uncaught exception: ' + (error.stack || error.message) + '\n';
        try { writer.write(text); } catch {}boot(text);
        if (!quiet) process.stderr.write(redact(text));process.exit(1);
    });
    const info = { recordedAt: new Date().toISOString(), pid: process.pid, nodeVersion: process.versions.node,
        nodeExecutable: process.execPath, backendRoot: path.resolve(__dirname, '../..'), logRoot: logs.root, port: process.env.PORT || '3000' };
    logs.snapshot('Environment', 'backend-' + process.pid + '.json', JSON.stringify(info, null, 2));
    logs.event('Backend', 'Startup: Node ' + info.nodeVersion + ' at ' + info.nodeExecutable + '; PID ' + info.pid);
    setImmediate(() => { try { logs.prune(); } catch (error) { logs.event('Backend', 'Log retention deferred: ' + error.message); } });
    return logs;
}
module.exports = { rootPath, createLogs, getLogs, redact, registerSecret, captureBackend };
