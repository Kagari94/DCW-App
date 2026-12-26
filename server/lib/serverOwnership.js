const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const project = path.resolve(__dirname, '../..');
const directory = () => process.env.COMPANION_SERVER_STATE_DIR || path.join(project, 'server/data');
const statePath = port => path.join(directory(), `server-instance-${port}.json`);
async function processes(action, options = {}) {
    if (options.records && options.records.length === 0) return action === 'Collect' ? { records: [] } : { stopped: [] };
    if (process.platform !== 'win32') throw Error('Local process control is supported on Windows.');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'serverProcesses.ps1'), '-Action', action];
    if (options.pid) args.push('-RootProcessId', String(options.pid));
    if (options.port) args.push('-Port', String(options.port));
    let temporary;
    try {
        if (options.records) {
            await fs.mkdir(directory(), { recursive: true });
            temporary = path.join(directory(), `server-processes-${randomUUID()}.json`);
            await fs.writeFile(temporary, JSON.stringify(options.records), { flag: 'wx' });args.push('-RecordsPath', temporary);
        }
        const { stdout } = await execute('powershell.exe', args, { windowsHide: true, timeout: 20000, maxBuffer: 262144 });
        return JSON.parse(stdout.replace(/^\uFEFF/, ''));
    } finally { if (temporary) await fs.unlink(temporary).catch(() => {}); }
}
const same = (a, b) => !!a && !!b && a.pid === b.pid && a.startedAt === b.startedAt && a.commandHash === b.commandHash && a.executable?.toLowerCase() === b.executable?.toLowerCase();
let instance, sequence = Promise.resolve(), pending = new Set();
// Windows refuses to replace a file that another process holds open without
// delete sharing (antivirus scans, the indexer, an editor or a control helper
// reading it). That surfaced as "EPERM ... rename" and aborted startup, so
// retry briefly before giving up.
const RENAME_RETRY = new Set(['EPERM', 'EACCES', 'EBUSY']);
async function replace(from, to) {
    for (let attempt = 0; ; attempt++) {
        try { return await fs.rename(from, to); }
        catch (error) {
            if (!RENAME_RETRY.has(error.code) || attempt >= 20) { await fs.unlink(from).catch(() => {});throw error; }
            await new Promise(resolve => setTimeout(resolve, 50 + attempt * 25));
        }
    }
}
async function save() {
    const temporary = statePath(instance.port) + '.' + instance.id;
    await fs.writeFile(temporary, JSON.stringify(instance));await replace(temporary, statePath(instance.port));
}
async function initialize(port) {
    await fs.mkdir(directory(), { recursive: true });
    const inspected = process.platform === 'win32' ? await processes('Inspect', { pid: process.pid }) :
        { identity: { pid: process.pid, startedAt: new Date().toISOString(), executable: process.execPath } };
    if (!inspected.identity) throw Error('Could not record this server process identity.');
    instance = { version: 1, id: randomUUID(), project, port: Number(port), owner: inspected.identity, children: [], state: 'starting' };
    await save();return instance;
}
function update(state, error = '') { if (!instance) return Promise.resolve();return sequence = sequence.catch(() => {}).then(async () => { instance.state = state;instance.error = error.slice(0, 4000);await save(); }); }
// Persist exact child identities before a transport can close its launcher.
// The small journal also permits cleanup after an app reopen or backend crash.
function trackChild(child) {
    if (!instance || !child?.pid || process.platform !== 'win32') return Promise.resolve();
    const task = sequence.catch(() => {}).then(async () => {
        const result = await processes('Inspect', { pid: child.pid });
        if (!result.identity) return;
        const tree = await processes('Collect', { records: [...instance.children, result.identity] });
        if (tree.records.length > 240) throw Error('Too many live companion helpers to track safely.');
        instance.children = tree.records;await save();
    });
    sequence = task.catch(() => {});
    pending.add(task);task.finally(() => pending.delete(task)).catch(() => {});return task;
}
async function collect() {
    await Promise.allSettled([...pending]);await sequence;
    return instance ? (await processes('Collect', { records: instance.children })).records : [];
}
async function stopChildren() {
    const records = await collect();
    if (records.length) await processes('Stop', { records });
}
module.exports = { project, statePath, processes, same, initialize, update, trackChild, collect, stopChildren, current: () => instance };
