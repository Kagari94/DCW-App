import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

// Only temporary external grants use this adapter. The upstream private standing
// workspace grants retain their original lifetime and delete-child guard.
export function externalGrantFactory(sdk, runtimeRoot, journalDirectory) {
    const require = createRequire(path.join(runtimeRoot, 'package.json'));
    const koffi = require('koffi');
    const deleteAce = koffi.load('advapi32.dll').func('__stdcall', 'DeleteAce', 'int', ['void *', 'uint32_t']);
    const key = value => path.resolve(value).toLowerCase();
    const identity = file => {
        for (let current = path.resolve(file); ; current = path.dirname(current)) { if (fs.lstatSync(current).isSymbolicLink()) throw Error('A journal root was redirected.');if (path.dirname(current) === current) break; }
        const s = fs.statSync(file, { bigint: true });return `${s.dev}:${s.ino}`;
    };
    const pointer = slot => koffi.decode(slot, 'void *');
    const bytes = acl => {
        if (!acl) return null;
        const size = koffi.decode(acl, 2, 'uint16_t');
        if (size < 8 || size > 65535) throw Error('Invalid external ACL size.');
        return Buffer.from(koffi.decode(acl, 'uint8_t', size));
    };
    const entries = acl => {
        const data = bytes(acl);if (!data) return [];
        const result = [];let offset = 8;
        for (let n = 0; n < data.readUInt16LE(4); n++) {
            const length = data.readUInt16LE(offset + 2);
            if (length < 8 || offset + length > data.length) throw Error('Invalid external ACL entry.');
            result.push({ index: n, offset, type: data[offset], flags: data[offset + 1], mask: data.readUInt32LE(offset + 4), sid: data.subarray(offset + 8, offset + length).toString('hex') });offset += length;
        }
        return result;
    };
    const guard = item => item.type === 1 && item.flags === 2 && (item.mask & 64) !== 0 && item.sid === '010100000000000100000000';
    const capability = item => item.type === 0 && item.mask === 1114454 && item.sid.slice(4, 16) === '000000000004' && parseInt(item.sid.slice(2, 4), 16) >= 2;
    function create(sid, recovery) {
        const grant = sdk.AclWriteGrant.create(sid), api = grant.api;
        if (!api || typeof api.getNamedSecurityInfoW !== 'function' || !Array.isArray(grant.revocablePaths)) {
            grant.dispose();throw Error('Pinned external ACL grant adapter is incompatible.');
        }
        const snapshots = new Map(), filename = journalDirectory && path.join(journalDirectory, crypto.createHash('sha256').update(sid).digest('hex') + '.json');
        let revoking = false, ended = false;
        const ownSid = Buffer.from(koffi.decode(grant.sidPtr, 'uint8_t', api.getLengthSid(grant.sidPtr))).toString('hex');
        const revokeReads = new Map();
        function save() {
            if (!filename) return;
            const value = { version: 1, pid: process.pid, sid, roots: [...snapshots.values()] };
            const temporary = filename + '.' + process.pid + '.tmp';
            const data = JSON.stringify(value);if (Buffer.byteLength(data) > 65536) throw Error('External grant journal exceeded its limit.');
            fs.writeFileSync(temporary, data, { flag: 'wx' });fs.renameSync(temporary, filename);
        }
        grant.api = { ...api, getNamedSecurityInfoW(name, type, information, ...slots) {
            const code = api.getNamedSecurityInfoW(name, type, information, ...slots);
            // This read occurs inside the SDK's per-root lock. A retired journal
            // alone cannot prove that a current guard still belongs to our SID.
            if (!code) {
                const all = entries(pointer(slots[2]));
                if (revoking) revokeReads.set(key(name), { own: all.some(item => item.sid === ownSid && capability(item)),
                    guard: all.some(guard), label: bytes(pointer(slots[3]))?.toString('base64') || null });
                else if (journalDirectory && snapshots.has(key(name))) {
                    // Transfer baseline ownership between overlapping app leases.
                    // The SDK lock serializes this read with their grant/revoke.
                    for (const record of fs.readdirSync(journalDirectory).filter(n => /^[a-f0-9]{64}\.json$/.test(n)).slice(0, 256)) {
                        const location = path.join(journalDirectory, record), stat = fs.lstatSync(location);
                        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536) throw Error('Invalid shared grant journal.');
                        const other = JSON.parse(fs.readFileSync(location, 'utf8'));
                        if (other.sid === sid || typeof other.sid !== 'string') continue;
                        const parts = other.sid.split('-').slice(2).map(Number);
                        if (parts.length !== 3 || parts[0] !== 4) continue;
                        const binary = Buffer.alloc(16);binary[0] = 1;binary[1] = 2;binary[7] = 4;binary.writeUInt32LE(parts[1], 8);binary.writeUInt32LE(parts[2], 12);
                        if (!all.some(item => capability(item) && item.sid === binary.toString('hex'))) continue;
                        const baseline = other.roots?.find(row => key(row.path) === key(name) && row.identity === snapshots.get(key(name)).identity && row.applied && !row.revoked && !row.guardPresent);
                        if (baseline) { Object.assign(snapshots.get(key(name)), { guardPresent: false, label: baseline.label });save();break; }
                    }
                }
            }
            return code;
        }, setNamedSecurityInfoW(name, type, information, owner, group, dacl, label) {
            const snapshot = snapshots.get(key(name));
            if (!snapshot || identity(name) !== snapshot.identity) throw Error('External root identity changed before ACL mutation.');
            if (revoking && information === 20 && label === null) {
                const observed = revokeReads.get(key(name));
                if (!observed?.own) {
                    if (observed && observed.guard === snapshot.guardPresent && observed.label === snapshot.label) {
                        snapshot.revoked = true;save();return 0;
                    }
                    throw Error('Retired capability is absent but its original guard/label state is uncertain; preserve current permissions for manual reconciliation.');
                }
                const all = entries(dacl);
                if (!all.some(capability)) {
                    if (!snapshot.guardPresent) {
                        const ownGuard = all.find(guard);
                        if (ownGuard) {
                            if (ownGuard.mask === 64) { if (!deleteAce(dacl, ownGuard.index)) throw Error('Could not remove owned external sandbox guard: Win32 ' + api.getLastError()); }
                            else { const preserved = bytes(dacl);preserved.writeUInt32LE(ownGuard.mask & ~64, ownGuard.offset + 4);dacl = preserved; }
                        }
                    }
                    // Restore just the original integrity label, preserving other
                    // applications' DACL changes and all original deny entries.
                    const current = observed.label;
                    const original = current === snapshot.appliedLabel || current === snapshot.label;
                    label = (original ? snapshot.label : current) ? Buffer.from(original ? snapshot.label : current, 'base64') : null;
                }
            }
            if (!revoking && information === 20) { snapshot.appliedLabel = bytes(label)?.toString('base64') || null;save(); }
            const code = api.setNamedSecurityInfoW(name, type, information, owner, group, dacl, label);
            if (code === 0) { snapshot[revoking ? 'revoked' : 'applied'] = true;save(); }
            return code;
        } };
        const wrapper = {
            add(name) {
                const slots = Array.from({ length: 5 }, () => Buffer.alloc(8));
                const code = api.getNamedSecurityInfoW(name, 1, 20, ...slots);
                if (code) throw Error('Read external ACL before grant: Win32 ' + code + ' ' + name);
                try {
                    snapshots.set(key(name), { path: name, identity: identity(name), guardPresent: entries(pointer(slots[2])).some(guard), label: bytes(pointer(slots[3]))?.toString('base64') || null });
                } finally { api.localFree(pointer(slots[4])); }
                save();grant.add(name);
            },
            dispose() {
                if (ended) return;
                ended = true;revoking = true;
                // A failed revoke keeps its compact journal for verified crash
                // recovery. Never retry a freed SDK SID object in this process.
                grant.dispose();
                if (filename) try { fs.unlinkSync(filename); } catch (error) { if (error.code !== 'ENOENT') throw error; }
            },
        };
        if (recovery) {
            for (const row of recovery.roots) {
                if (row.revoked) { snapshots.set(key(row.path), row);continue; }
                if (identity(row.path) !== row.identity) throw Error('Recovery root was replaced.');
                snapshots.set(key(row.path), row);
                const slots = Array.from({ length: 5 }, () => Buffer.alloc(8));
                const code = api.getNamedSecurityInfoW(row.path, 1, 20, ...slots);if (code) throw Error('Read retired grant: Win32 ' + code);
                let untouched;
                try { untouched = !row.applied && entries(pointer(slots[2])).some(capability) === false &&
                    entries(pointer(slots[2])).some(guard) === row.guardPresent && (bytes(pointer(slots[3]))?.toString('base64') || null) === row.label; }
                finally { api.localFree(pointer(slots[4])); }
                if (!untouched) grant.revocablePaths.push(row.path);
            }
        }
        return wrapper;
    }
    return { create };
}

// Recovery revokes only a recorded SID whose process is definitely dead. It
// never grants first, revokes unknown SIDs, or treats an inaccessible PID as dead.
export function recoverExternalGrants(sdk, runtimeRoot, directory, root) {
    if (!fs.existsSync(directory)) return;
    for (const name of fs.readdirSync(directory)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = path.join(directory, name), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024) throw Error('Invalid external grant recovery journal.');
        const record = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (record.version !== 1 || !Number.isInteger(record.pid) || record.pid < 1 || !/^S-1-4-\d+-\d+$/.test(record.sid) || !Array.isArray(record.roots) || record.roots.length > 17) throw Error('Invalid external grant recovery identity.');
        if (!record.roots.some(item => path.resolve(item.path).toLowerCase() === path.resolve(root).toLowerCase())) continue;
        try { process.kill(record.pid, 0);throw Error('An external folder capability is still in use.'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
        // Revoke the complete recorded set: partial recovery could discard the
        // only journal for another root still carrying this same capability.
        externalGrantFactory(sdk, runtimeRoot, directory).create(record.sid, record).dispose();
    }
}
