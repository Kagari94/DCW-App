const { DatabaseSync } = require('node:sqlite');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { LIMITS, invalid } = require('./config');

function createTaskStore(filename = path.join(__dirname, '../../data/scheduled-tasks.db')) {
    if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true });
    const db = new DatabaseSync(filename);
    db.exec(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=1048576;
        PRAGMA wal_autocheckpoint=128;
        CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS task_runs(id TEXT PRIMARY KEY, task TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS task_run_order ON task_runs(task,created DESC);
        CREATE TABLE IF NOT EXISTS task_notices(id TEXT PRIMARY KEY, task TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS task_meta(key TEXT PRIMARY KEY, data TEXT NOT NULL);`);
    const decode = row => row ? JSON.parse(row.data) : null;
    const read = (table, key, value) => decode(db.prepare(`SELECT data FROM ${table} WHERE ${key}=?`).get(value));
    const put = (table, id, data) => db.prepare(`INSERT INTO ${table}(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(id, JSON.stringify(data));
    function transaction(run) {
        db.exec('BEGIN IMMEDIATE');
        try { const result = run(); db.exec('COMMIT'); return result; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    function prune(at) {
        const before = at - LIMITS.days * 86400000;
        db.prepare('DELETE FROM task_runs WHERE created<?').run(before);
        db.prepare('DELETE FROM task_notices WHERE created<?').run(before);
        for (const row of db.prepare('SELECT id FROM tasks').all()) db.prepare(`DELETE FROM task_runs WHERE task=? AND id NOT IN
            (SELECT id FROM task_runs WHERE task=? ORDER BY created DESC,rowid DESC LIMIT ?)`).run(row.id, row.id, LIMITS.runs);
        db.prepare(`DELETE FROM task_notices WHERE id NOT IN (SELECT id FROM task_notices ORDER BY created DESC,rowid DESC LIMIT ?)`).run(LIMITS.notifications);
        // Bound retained payloads, not just row counts; keep current baselines.
        let bytes = retainedBytes();
        for (const table of ['task_runs', 'task_notices']) {
            while (bytes > LIMITS.storageBytes) {
                const row = db.prepare(`SELECT id,length(CAST(data AS BLOB)) AS bytes FROM ${table} ORDER BY created,rowid LIMIT 1`).get();
                if (!row) break;
                db.prepare(`DELETE FROM ${table} WHERE id=?`).run(row.id);bytes -= row.bytes;
            }
        }
        if (bytes > LIMITS.storageBytes) throw invalid('Task storage limit reached. Narrow the saved tasks or delete one.', 507);
    }
    function retainedBytes() {
        return ['tasks', 'task_runs', 'task_notices', 'task_meta'].reduce((total, table) => total + Number(db.prepare(`SELECT coalesce(sum(length(CAST(data AS BLOB))),0) AS n FROM ${table}`).get().n), 0);
    }
    function saveRun(run) {
        db.prepare('INSERT INTO task_runs(id,task,created,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
            .run(run.id, run.taskId, run.created, JSON.stringify(run));
    }
    function saveNotice(notice) {
        db.prepare('INSERT INTO task_notices(id,task,created,data) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING')
            .run(notice.id, notice.taskId, notice.created, JSON.stringify(notice));
    }
    return { transaction, prune, retainedBytes,
        list: () => db.prepare('SELECT data FROM tasks ORDER BY rowid').all().map(decode),
        get: id => read('tasks', 'id', id), save: task => put('tasks', task.id, task),
        remove: id => transaction(() => {
            for (const table of ['task_runs', 'task_notices']) db.prepare(`DELETE FROM ${table} WHERE task=?`).run(id);
            db.prepare('DELETE FROM tasks WHERE id=?').run(id);
        }),
        runs: id => db.prepare('SELECT data FROM task_runs WHERE task=? ORDER BY created DESC,rowid DESC LIMIT ?').all(id, LIMITS.runs).map(decode),
        saveRun, saveNotice,
        unread: () => db.prepare('SELECT data FROM task_notices ORDER BY created DESC,rowid DESC LIMIT ?').all(LIMITS.notifications).map(decode).filter(n => !n.read),
        acknowledge: ids => transaction(() => {
            for (const id of ids) { const notice = read('task_notices', 'id', id);if (notice) db.prepare('UPDATE task_notices SET data=? WHERE id=?').run(JSON.stringify({ ...notice, read: true }), id); }
        }),
        meta: key => read('task_meta', 'key', key),
        setMeta: (key, value) => db.prepare('INSERT INTO task_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run(key, JSON.stringify(value)),
        checkpoint: () => db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum(128)'), close: () => db.close() };
}
module.exports = { createTaskStore };
