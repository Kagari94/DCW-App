const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = message => { throw Object.assign(new Error(message), { status: 409 }); };

// Payloads are moved out of the public model library, never copied into RAM.
function createLibraryTrash({ libraryDir, trashDir, validTarget, now = Date.now, retentionMs = 3 * 86400000 }) {
    const inside = (root, target) => { const r = path.relative(path.resolve(root), path.resolve(target)); return r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); };
    function safeTree(root, target) {
        if (!inside(root, target)) fail('Invalid library cleanup path.');
        let ancestor = path.resolve(root);
        for (;;) { if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) fail('Linked library roots need manual review.');const parent = path.dirname(ancestor);if (parent === ancestor) break;ancestor = parent; }
        let parent = target;
        while (parent !== path.resolve(root)) {
            if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) fail('Linked library files need manual review.');
            parent = path.dirname(parent);
        }
        if (!fs.existsSync(target)) return 0;
        const stat = fs.lstatSync(target);
        return stat.isDirectory() ? fs.readdirSync(target).reduce((n, name) => n + safeTree(root, path.join(target, name)), 0) : stat.size;
    }
    function write(file, entry) {
        const temporary = file + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify(entry, null, 2));
        fs.renameSync(temporary, file);
    }
    function read(id) {
        if (!uuid.test(id || '')) fail('Invalid removed item ID.');
        const dir = path.join(trashDir, id), file = path.join(dir, 'entry.json');
        safeTree(trashDir, dir);
        if (fs.statSync(file).size > 1024 * 1024) fail('Removed item metadata is too large.');
        const e = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (e.version !== 1 || e.id !== id || !['character', 'outfit'].includes(e.kind) || !Number.isFinite(e.expiresAt) || !Number.isFinite(e.removedAt) || !Array.isArray(e.targets) || e.targets.length > 3 ||
            e.targets.some((t, i) => t.stash !== 'item' + i || !validTarget(e, t.relative) || !inside(libraryDir, path.resolve(libraryDir, t.relative)))) fail('Invalid removed item metadata.');
        return e;
    }
    function discard(id) {
        const entry = read(id), directory = path.join(trashDir, id);
        if (entry.pending) fail('An interrupted removal needs restoration before cleanup.');
        safeTree(trashDir, directory);
        fs.rmSync(directory, { recursive: true });
    }
    function entries(purge = true) {
        if (!fs.existsSync(trashDir)) return [];
        const result = [];
        for (const item of fs.readdirSync(trashDir, { withFileTypes: true })) {
            if (!item.isDirectory() || !uuid.test(item.name)) continue;
            try {
                const e = read(item.name);
                if (purge && !e.pending && e.expiresAt <= now()) discard(e.id);
                else result.push(e);
            } catch (error) { console.warn('Retained library item needs review: ' + item.name + ': ' + error.message); }
        }
        return result.sort((a, b) => b.removedAt - a.removedAt);
    }
    function remove(details, relativeTargets, commit = () => {}, rollback = () => {}) {
        const id = randomUUID(), dir = path.join(trashDir, id);
        const targets = relativeTargets.map((relative, i) => ({ relative, stash: 'item' + i }));
        for (const target of targets) if (!validTarget(details, target.relative)) fail('Invalid model removal target.');
        const entry = { ...details, version: 1, id, removedAt: now(), expiresAt: now() + retentionMs, targets, pending: true,
            bytes: targets.reduce((n, t) => n + safeTree(libraryDir, path.resolve(libraryDir, t.relative)), 0) };
        fs.mkdirSync(dir, { recursive: true });
        safeTree(trashDir, dir);write(path.join(dir, 'entry.json'), entry);
        const moved = [];
        try {
            for (const t of targets) { const source = path.resolve(libraryDir, t.relative); if (fs.existsSync(source)) { fs.renameSync(source, path.join(dir, t.stash)); moved.push(t); } }
            commit();entry.pending = false;write(path.join(dir, 'entry.json'), entry);
        } catch (error) {
            for (const t of moved.reverse()) { const target = path.resolve(libraryDir, t.relative); if (fs.existsSync(target)) fail('Removal interrupted; retained files need restoration.');fs.mkdirSync(path.dirname(target), { recursive: true });fs.renameSync(path.join(dir, t.stash), target); }
            rollback();fs.rmSync(dir, { recursive: true });throw error;
        }
        return entry;
    }
    function restore(id, commit = () => {}, rollback = () => {}) {
        const entry = read(id), dir = path.join(trashDir, id), moved = [];
        for (const t of entry.targets) { const target = path.resolve(libraryDir, t.relative);safeTree(libraryDir, target);if (fs.existsSync(target)) fail('An item already exists at the restore location.'); }
        try {
            for (const t of entry.targets) if (fs.existsSync(path.join(dir, t.stash))) { const target = path.resolve(libraryDir, t.relative);fs.mkdirSync(path.dirname(target), { recursive: true });fs.renameSync(path.join(dir, t.stash), target);moved.push(t); }
            commit(entry);
        } catch (error) {
            for (const t of moved.reverse()) fs.renameSync(path.resolve(libraryDir, t.relative), path.join(dir, t.stash));
            rollback();
            throw error;
        }
        fs.rmSync(dir, { recursive: true });return entry;
    }
    return { entries, remove, restore, discard, read };
}
module.exports = { createLibraryTrash };
