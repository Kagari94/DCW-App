const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createLibraryTrash } = require('./library-trash');

const CHARACTERS_DIR = path.join(__dirname, '../../client/public/models/characters');
const VOICES_DIR = path.join(__dirname, '../data/voices');
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const preparedKey = key => typeof key === 'string' && /^character:(?:prepared:[a-f0-9]{64}|scarlet)$/i.test(key);
const animationFile = name => /^[^/\\]+\.(?:vrma|json)$/i.test(name) && name !== '.' && name !== '..';
const modelFile = name => typeof name === 'string' && path.basename(name) === name && name.toLowerCase().endsWith('.vrm');
const modelUrl = name => `/models/characters/${name.split('/').map(encodeURIComponent).join('/')}`;

function badRequest(message) { throw Object.assign(new Error(message), { status: 400 }); }
function createCharacterStore({ charactersDir = CHARACTERS_DIR, voicesDir = VOICES_DIR,
    trashDir = charactersDir === CHARACTERS_DIR ? path.join(__dirname, '../data/character-trash') : charactersDir + '-trash', now = Date.now } = {}) {
    const trash = createLibraryTrash({ libraryDir: charactersDir, trashDir, now, validTarget: (e, relative) => {
        if (typeof relative !== 'string') return false;
        if (e.kind === 'character') return (ID_PATTERN.test(e.characterId || '') || modelFile(e.characterId)) && relative === e.characterId;
        return e.kind === 'outfit' && ID_PATTERN.test(e.characterId || '') && (ID_PATTERN.test(e.outfitId || '') || e.outfitId === 'default') &&
            (relative === path.join(e.characterId, 'outfits', e.outfitId) || e.outfitId === 'default' && relative === path.join(e.characterId, 'model.vrm'));
    } });
    function directoryFor(id) {
        if (!ID_PATTERN.test(id)) badRequest('Invalid character ID.');
        return path.join(charactersDir, id);
    }
    function animationName(filename) {
        return path.parse(filename).name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
    }

    function outfitDirectoryFor(id, outfitId) {
        if (outfitId !== 'default' && !ID_PATTERN.test(outfitId || '')) badRequest('Invalid outfit ID.');
        return path.join(directoryFor(id), 'outfits', outfitId);
    }

    function readManifest(id) {
        return JSON.parse(fs.readFileSync(path.join(directoryFor(id), 'character.json'), 'utf8'));
    }

    function manifestOutfits(manifest) {
        const outfits = manifest.outfits || [{ id: 'default', name: 'Default' }];
        if (!Array.isArray(outfits) || !outfits.length) badRequest('Invalid outfit list.');
        const ids = new Set();
        for (const outfit of outfits) {
            if (!outfit || (outfit.id !== 'default' && !ID_PATTERN.test(outfit.id || '')) || ids.has(outfit.id) ||
                typeof outfit.name !== 'string' || !outfit.name.trim() || outfit.name.length > 80 ||
                (outfit.image && outfit.image !== 'preview.webp') ||
                (outfit.imageRevision && !ID_PATTERN.test(outfit.imageRevision)) ||
                (outfit.originalName && !modelFile(outfit.originalName))) badRequest('Invalid outfit details.');
            ids.add(outfit.id);
        }
        return outfits;
    }

    function readPersonality(directory, fallback) {
        const filename = path.join(directory, 'SOUL.md');
        if (!fs.existsSync(filename)) return fallback || '';
        if (fs.lstatSync(filename).isSymbolicLink() || fs.statSync(filename).size > 20000) throw new Error('SOUL.md is linked or too large.');
        const content = fs.readFileSync(filename, 'utf8').trim();
        if (content.length > 5000) throw new Error('SOUL.md must be at most 5000 characters.');
        return content;
    }

    function readCharacter(id) {
        if (ID_PATTERN.test(id || '')) {
            const directory = directoryFor(id);
            const manifest = readManifest(id);
            if (manifest.version !== 1 || manifest.id !== id ||
                !['model.vrm', null].includes(manifest.model)) throw new Error(`Invalid character manifest: ${id}`);
            validateProfile(manifest);
            if ((manifest.image && manifest.image !== 'preview.webp') ||
                (manifest.imageRevision && !ID_PATTERN.test(manifest.imageRevision))) badRequest('Invalid companion image.');
            if (manifest.preparedKey) {
                if (!preparedKey(manifest.preparedKey) || manifest.model !== null || manifest.legacyFile) badRequest('Invalid prepared character profile.');
                return {id, name:manifest.name, personality:readPersonality(directory, manifest.personality), voice:manifest.voice || null,
                    preparedKey:manifest.preparedKey, modelName:manifest.name, modelUrl:'', outfits:[], activeOutfit:'', animations:[], legacy:false};
            }
            const originalFilename = manifest.legacyFile || `${id}/model.vrm`;
            const listed = manifestOutfits(manifest);
            if (listed.some(o => o.id === 'default') && !fs.existsSync(path.join(charactersDir, originalFilename))) throw new Error(`Character model missing: ${id}`);
            const outfits = listed.map(outfit => {
                const filename = outfit.id === 'default' ? originalFilename : `${id}/outfits/${outfit.id}/model.vrm`;
                const imagePath = path.join(outfitDirectoryFor(id, outfit.id), 'preview.webp');
                return { id: outfit.id, name: outfit.name, modelUrl: modelUrl(filename),
                    modelName: outfit.originalName || (outfit.id === 'default' ? manifest.legacyFile || 'model.vrm' : 'model.vrm'),
                    available: fs.existsSync(path.join(charactersDir, filename)),
                    imageUrl: outfit.image && fs.existsSync(imagePath)
                        ? `${modelUrl(id)}/outfits/${outfit.id}/preview.webp?v=${outfit.imageRevision || '1'}` : null };
            });
            // A removed outfit file must not make the whole companion disappear.
            const active = outfits.find(outfit => outfit.id === manifest.activeOutfit && outfit.available) || outfits.find(outfit => outfit.available) || outfits[0];
            const animationDirectory = path.join(directory, 'animations');
            const animations = fs.existsSync(animationDirectory)
                ? fs.readdirSync(animationDirectory).filter(animationFile).sort().map(file => ({
                    name: animationName(file),
                    url: `${modelUrl(id)}/animations/${encodeURIComponent(file)}`,
                })).filter(entry => entry.name)
                : [];
            return {
                id, name: manifest.name, personality: readPersonality(directory, manifest.personality),
                imageUrl: manifest.image && fs.existsSync(path.join(directory, 'preview.webp'))
                    ? `${modelUrl(id)}/preview.webp?v=${manifest.imageRevision || '1'}` : null,
                voice: manifest.voice || null, modelName: active.modelName,
                modelUrl: active.modelUrl, outfits, activeOutfit: active.id, animations, legacy: false,
            };
        }
        if (!modelFile(id) || !fs.existsSync(path.join(charactersDir, id))) return null;
        return { id, name: path.parse(id).name, personality: '', voice: null,
            modelName: id, modelUrl: modelUrl(id), animations: [], legacy: true };
    }

    function listCharacters() {
        trash.entries();
        if (!fs.existsSync(charactersDir)) return [];
        const entries = fs.readdirSync(charactersDir, { withFileTypes: true });
        const characters = [];
        for (const entry of entries) {
            if (!((entry.isDirectory() && ID_PATTERN.test(entry.name)) || (entry.isFile() && modelFile(entry.name)))) continue;
            try { characters.push(readCharacter(entry.name)); }
            catch (error) { console.warn(`Skipping invalid character ${entry.name}: ${error.message}`); }
        }
        return characters.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
    }

    function validateProfile({ name, personality = '', voice = {}, legacyFile = null, model = null, preparedKey: key }) {
        if (typeof name !== 'string' || !name.trim() || name.length > 80) badRequest('Character name must be 1–80 characters.');
        if (typeof personality !== 'string' || personality.length > 5000) badRequest('Personality must be at most 5000 characters.');
        if (legacyFile && (!modelFile(legacyFile) || !fs.existsSync(path.join(charactersDir, legacyFile)))) badRequest('Existing VRM not found.');
        if (!legacyFile && model !== 'model.vrm' && !(model === null && preparedKey(key))) badRequest('Character model is missing.');
        if (!voice || typeof voice !== 'object' || !['kokoro', 'pocket-tts'].includes(voice.backend) ||
            typeof voice.kokoro !== 'string' || typeof voice.pocket !== 'string') badRequest('Invalid character voice.');
        return { name: name.trim(), personality: personality.trim(), voice, legacyFile, model };
    }

    function writeManifest(id, manifest) {
        const directory = directoryFor(id);
        const destination = path.join(directory, 'character.json');
        const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
        fs.mkdirSync(directory, { recursive: true });
        try {
            fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2), { flag: 'wx' });
            fs.renameSync(temporary, destination);
        } finally { fs.rmSync(temporary, { force: true }); }
        return readCharacter(id);
    }

    function createCharacter({ name, personality = '', voice, legacyFile = null, model = null, preparedKey: key, id = crypto.randomUUID() }) {
        if (key !== undefined && (!preparedKey(key) || legacyFile || model)) badRequest('Invalid prepared character key.');
        const manifest = { version: 1, id, ...validateProfile({ name, personality, voice, legacyFile, model, preparedKey:key }), ...(key ? {preparedKey:key} : {}) };
        if (!key && !legacyFile && !fs.existsSync(path.join(directoryFor(id), 'model.vrm'))) badRequest('Uploaded VRM is missing.');
        return writeManifest(id, manifest);
    }

    function updateCharacter(id, patch) {
        const manifest = readManifest(id);
        const updated = { ...manifest,
            ...(patch.name !== undefined && { name: patch.name }),
            ...(patch.personality !== undefined && { personality: patch.personality }),
            ...(patch.voice !== undefined && { voice: { ...manifest.voice, ...patch.voice } }),
        };
        const valid = { ...updated, ...validateProfile(updated) };
        if (patch.personality !== undefined) {
            const filename = path.join(directoryFor(id), 'SOUL.md');
            if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink()) badRequest('Linked SOUL.md refused.');
            fs.writeFileSync(filename, valid.personality + '\n', 'utf8');
        }
        return writeManifest(id, valid);
    }

    // Check both the requested path and its real location before removing files.
    // Junctions must not let a character folder point outside the library.
    function removalPath(target) {
        const root = path.resolve(charactersDir);
        const resolved = path.resolve(target);
        const outside = relative => relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
        const relative = path.relative(root, resolved);
        if (!relative || outside(relative)) badRequest('Invalid removal path.');
        let existing = resolved;
        while (!fs.existsSync(existing)) existing = path.dirname(existing);
        if (outside(path.relative(fs.realpathSync(root), fs.realpathSync(existing)))) {
            badRequest('Cannot remove files outside the character library.');
        }
        return resolved;
    }

    function removeCharacter(id) {
        if (!ID_PATTERN.test(id || '') && !modelFile(id)) badRequest('Invalid character ID.');
        const target = removalPath(ID_PATTERN.test(id) ? directoryFor(id) : path.join(charactersDir, id));
        if (!fs.existsSync(target)) throw Object.assign(new Error('Companion not found.'), { status: 404 });
        if (modelFile(id)) {
            // A loose VRM can be the original model of multiple saved companions.
            for (const entry of fs.readdirSync(charactersDir, { withFileTypes: true })) {
                if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
                const manifestPath = path.join(directoryFor(entry.name), 'character.json');
                if (fs.existsSync(manifestPath) && readManifest(entry.name).legacyFile?.toLowerCase() === id.toLowerCase()) {
                    throw Object.assign(new Error('This VRM is used by a saved companion. Remove that companion first.'), { status: 409 });
                }
            }
            // Removed profiles may share this source in recovery. Restoring one
            // restores its retained source as part of the same transaction.
        }
        const character = readCharacter(id);
        return trash.remove({ kind: 'character', characterId: id, name: character?.name || id,
            legacyFile: ID_PATTERN.test(id) ? readManifest(id).legacyFile || null : null }, [id]);
    }

    function modelPath(id, outfitId) {
        const character = readCharacter(id);
        if (!character) throw Object.assign(new Error('Character not found.'), { status: 404 });
        if (outfitId !== undefined && typeof outfitId !== 'string') badRequest('Invalid outfit ID.');
        const outfit = character.legacy ? null : character.outfits.find(item => item.id === (outfitId || character.activeOutfit));
        if ((!character.legacy && !outfit) || (character.legacy && outfitId && outfitId !== 'default')) badRequest('Outfit not found.');
        if (outfit && !outfit.available) throw Object.assign(new Error('Outfit model is missing.'), { status: 404 });
        const url = outfit?.modelUrl || character.modelUrl;
        const prefix = '/models/characters/';
        if (!url.startsWith(prefix)) badRequest('Invalid model location.');
        const target = path.resolve(charactersDir, decodeURIComponent(url.slice(prefix.length)));
        // Resolve symlinks too: this endpoint serves library models only.
        const root = fs.realpathSync(charactersDir) + path.sep;
        const resolved = fs.realpathSync(target);
        if (!resolved.startsWith(root) || !resolved.toLowerCase().endsWith('.vrm') || !fs.statSync(resolved).isFile()) badRequest('Invalid model location.');
        return resolved;
    }

    function getOutfit(id, outfitId) {
        const outfit = readCharacter(id)?.outfits?.find(item => item.id === outfitId);
        if (!outfit) badRequest('Outfit not found.');
        return outfit;
    }

    function addOutfit(id, { name, outfitId = crypto.randomUUID(), originalName }) {
        if (outfitId === 'default') badRequest('The default outfit already exists.');
        const manifest = readManifest(id);
        const outfits = manifestOutfits(manifest);
        if (outfits.some(outfit => outfit.id === outfitId)) badRequest('Outfit already exists.');
        if (!fs.existsSync(path.join(outfitDirectoryFor(id, outfitId), 'model.vrm'))) badRequest('Uploaded outfit model is missing.');
        const updated = { ...manifest, outfits: [...outfits, { id: outfitId, name: typeof name === 'string' ? name.trim() : name, originalName }] };
        manifestOutfits(updated);
        return writeManifest(id, updated);
    }

    function updateOutfit(id, outfitId, patch) {
        getOutfit(id, outfitId);
        const manifest = readManifest(id);
        const updated = { ...manifest, outfits: manifestOutfits(manifest).map(outfit => outfit.id === outfitId
            ? { ...outfit, ...(patch.name !== undefined && { name: typeof patch.name === 'string' ? patch.name.trim() : patch.name }),
                ...(patch.image !== undefined && { image: patch.image, imageRevision: patch.imageRevision }) } : outfit) };
        manifestOutfits(updated);
        return writeManifest(id, updated);
    }

    function selectOutfit(id, outfitId) {
        if (!getOutfit(id, outfitId).available) badRequest('Outfit model is missing.');
        return writeManifest(id, { ...readManifest(id), activeOutfit: outfitId });
    }

    function removeOutfit(id, outfitId) {
        getOutfit(id, outfitId);
        const directory = removalPath(outfitDirectoryFor(id, outfitId));
        const manifest = readManifest(id);
        if (manifestOutfits(manifest).length === 1) badRequest('Keep one outfit, or remove the whole companion instead.');
        const remaining = manifestOutfits(manifest).filter(outfit => outfit.id !== outfitId);
        const updated = { ...manifest,
            outfits: remaining,
            activeOutfit: manifest.activeOutfit === outfitId || outfitId === 'default' && !manifest.activeOutfit ? remaining[0].id : manifest.activeOutfit,
        };
        const outfit = getOutfit(id, outfitId);
        const record = manifestOutfits(manifest).find(o => o.id === outfitId);
        let result;
        const targets = [path.relative(charactersDir, directory)];
        if (outfitId === 'default' && !manifest.legacyFile) targets.push(path.join(id, 'model.vrm'));
        trash.remove({ kind: 'outfit', characterId: id, outfitId, name: outfit.name, characterName: manifest.name, outfit: record, outfitIndex: manifestOutfits(manifest).findIndex(o => o.id === outfitId) },
            targets, () => { result = writeManifest(id, updated); }, () => writeManifest(id, manifest));
        return result;
    }

    function listRemoved() {
        return trash.entries().map(({ id, kind, characterId, outfitId, name, characterName, removedAt, expiresAt, bytes, pending }) =>
            ({ id, kind, characterId, outfitId, name, characterName, removedAt, expiresAt, bytes, pending }));
    }
    function restoreRemoved(id) {
        trash.entries();
        const entry = trash.read(id);
        if (entry.kind === 'character') {
            const restoreCharacter = () => trash.restore(id, restored => { if (!readCharacter(restored.characterId)) badRequest('Restored model could not be read.'); });
            if (entry.legacyFile && (!modelFile(entry.legacyFile) || !fs.existsSync(path.join(charactersDir, entry.legacyFile)))) {
                const source = modelFile(entry.legacyFile) && trash.entries().find(item => item.kind === 'character' && item.characterId.toLowerCase() === entry.legacyFile.toLowerCase());
                if (!source) throw Object.assign(new Error('The original VRM is unavailable. Restore its source file before restoring this companion.'), { status: 409 });
                // If the profile conflicts or fails validation, both payloads
                // return to recovery; no extra visible source is left behind.
                trash.restore(source.id, restoreCharacter);
            } else restoreCharacter();
        } else {
            const manifest = readManifest(entry.characterId);
            if (manifestOutfits(manifest).some(o => o.id === entry.outfitId)) badRequest('That outfit already exists.');
            trash.restore(id, restored => { const outfits = [...manifestOutfits(manifest)];outfits.splice(Math.min(Math.max(0, restored.outfitIndex || 0), outfits.length), 0, restored.outfit);return writeManifest(restored.characterId, { ...manifest, outfits }); }, () => writeManifest(entry.characterId, manifest));
        }
        return listRemoved();
    }
    function deleteRemoved(id) {
        const entries = trash.entries(), item = trash.read(id);
        if (item.kind === 'character' && modelFile(item.characterId) && entries.some(entry => entry.kind === 'character' && entry.legacyFile?.toLowerCase() === item.characterId.toLowerCase())) {
            throw Object.assign(new Error('This VRM is needed by a companion in Removed items. Restore or permanently delete that companion first.'), { status: 409 });
        }
        trash.discard(id); return listRemoved();
    }

    function updateCharacterImage(id, imageRevision) {
        return writeManifest(id, { ...readManifest(id), image: 'preview.webp', imageRevision });
    }

    function voiceFromSettings(settings) {
        return { backend: settings.ttsBackend || 'kokoro', kokoro: settings.voice || 'af_bella',
            pocket: settings.pocketTts?.voice || '' };
    }

    function profileVoiceSettings(settings, character) {
        if (!character?.voice) return settings;
        const pocket = character.voice.pocket || '';
        const base = process.env.COMPANION_VOICE_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}/voices`;
        const url = pocket && !pocket.includes('://') && fs.existsSync(path.join(voicesDir, pocket))
            ? `${base.replace(/\/$/, '')}/${encodeURIComponent(pocket)}` : pocket;
        return { ...settings, ttsBackend: character.voice.backend, voice: character.voice.kokoro,
            pocketTts: { ...settings.pocketTts, voice: url } };
    }

    return { directoryFor, outfitDirectoryFor, readCharacter, listCharacters, createCharacter, updateCharacter, removeCharacter,
        modelPath, getOutfit, addOutfit, updateOutfit, selectOutfit, removeOutfit, updateCharacterImage,
        voiceFromSettings, profileVoiceSettings, listRemoved, restoreRemoved, deleteRemoved };
}

module.exports = { CHARACTERS_DIR, animationFile, createCharacterStore, ...createCharacterStore() };
