const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createCharacterStore } = require('../server/lib/characters');
const { createSettingsStore } = require('../server/settings');
const { withCharacterContext } = require('../server/lib/toolCallLoop');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-characters-test-'));
    const charactersDir = path.join(root, 'characters');
    const voicesDir = path.join(root, 'voices');
    fs.mkdirSync(charactersDir);
    fs.mkdirSync(voicesDir);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, charactersDir, voicesDir,
        store: createCharacterStore({ charactersDir, voicesDir }) };
}

const voice = { pocket: 'Hsin.safetensors' };

test('existing VRMs get separate persistent profiles without moving the model or voice', t => {
    const { charactersDir, voicesDir, store } = fixture(t);
    fs.writeFileSync(path.join(charactersDir, 'Hsin Default.vrm'), 'model');
    fs.writeFileSync(path.join(voicesDir, 'Hsin.safetensors'), 'voice');
    const first = store.createCharacter({ name: 'Hsin', personality: 'Warm and curious.',
        legacyFile: 'Hsin Default.vrm', voice });
    const second = store.createCharacter({ name: 'Other', legacyFile: 'Hsin Default.vrm',
        voice });
    assert.notEqual(first.id, second.id);
    assert.equal(first.modelUrl, '/models/characters/Hsin%20Default.vrm');
    assert.equal(store.readCharacter(first.id).personality, 'Warm and curious.');
    assert.deepEqual(store.readCharacter(second.id).voice, voice);
    assert.equal(fs.readFileSync(path.join(charactersDir, 'Hsin Default.vrm'), 'utf8'), 'model');
    assert.equal(fs.readFileSync(path.join(voicesDir, 'Hsin.safetensors'), 'utf8'), 'voice');
    assert.equal(store.listCharacters().length, 3); // two profiles and the selectable loose VRM

    store.updateCharacter(first.id, { name: 'Hsin Revised', voice: { pocket: 'another.safetensors' } });
    assert.equal(store.readCharacter(first.id).name, 'Hsin Revised');
    assert.equal(store.readCharacter(first.id).voice.pocket, 'another.safetensors');
    assert.equal(store.readCharacter(second.id).voice.pocket, 'Hsin.safetensors');
});

test('uploaded profiles use nested URLs, shared voice references and optional animation discovery', t => {
    const { charactersDir, voicesDir, store } = fixture(t);
    const id = randomUUID();
    const directory = store.directoryFor(id);
    fs.mkdirSync(path.join(directory, 'animations'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'model.vrm'), 'model');
    fs.writeFileSync(path.join(directory, 'animations', 'wave.vrma'), 'animation');
    fs.writeFileSync(path.join(directory, 'animations', 'flourish_bow.json'), '{}');
    fs.writeFileSync(path.join(directory, 'animations', 'ignore.txt'), 'x');
    fs.writeFileSync(path.join(voicesDir, 'Hsin.safetensors'), 'voice');
    const created = store.createCharacter({ id, name: 'Companion', model: 'model.vrm', voice });
    assert.equal(created.modelUrl, `/models/characters/${id}/model.vrm`);
    assert.deepEqual(created.animations.map(item => item.name), ['flourish_bow', 'wave']);
    assert.equal(created.animations[1].url, `/models/characters/${id}/animations/wave.vrma`);
    assert.equal(store.profileVoiceSettings({ pocketTts: { streaming: true } }, created).pocketTts.voice,
        'http://127.0.0.1:3000/voices/Hsin.safetensors');
    assert.equal(store.voiceFromSettings({ pocketTts: { voice: 'http://localhost:3000/voices/Hsin.safetensors' } }).pocket,
    'http://localhost:3000/voices/Hsin.safetensors');
    assert.equal(fs.existsSync(path.join(charactersDir, id, 'character.json')), true);
});

test('invalid IDs and model paths cannot escape the character directory', t => {
    const { store } = fixture(t);
    assert.throws(() => store.directoryFor('../voices'), { status: 400 });
    assert.throws(() => store.createCharacter({ name: 'Bad', legacyFile: '../outside.vrm', voice }), { status: 400 });
    assert.throws(() => store.createCharacter({ name: 'Bad', model: 'model.vrm', voice }), { status: 400 });
});

test('switching companions restores each voice and leaves shared TTS options intact', t => {
    const { root, charactersDir, store } = fixture(t);
    fs.writeFileSync(path.join(charactersDir, 'base.vrm'), 'model');
    const first = store.createCharacter({ name: 'First', legacyFile: 'base.vrm', voice });
    const second = store.createCharacter({ name: 'Second', legacyFile: 'base.vrm',
        voice: { backend: 'kokoro', kokoro: 'af_bella', pocket: '' } });
    const settingsPath = path.join(root, 'settings.json');
    const secondPath = path.join(store.directoryFor(second.id), 'character.json');
    const firstPath = path.join(store.directoryFor(first.id), 'character.json');
    const oldFirst = { ...JSON.parse(fs.readFileSync(firstPath)), voice: { backend: 'kokoro', kokoro: 'af_bella', ...voice } };
    const oldSecond = { ...JSON.parse(fs.readFileSync(secondPath)), voice: { backend: 'kokoro', kokoro: 'af_bella' } };
    fs.writeFileSync(firstPath, JSON.stringify(oldFirst));
    fs.writeFileSync(secondPath, JSON.stringify(oldSecond));
    fs.writeFileSync(settingsPath, JSON.stringify({ ttsBackend: 'kokoro', voice: 'af_bella',
        currentCharacter: first.id, pocketTts: { voice: 'global.safetensors', streaming: true, quantization: 'int8' } }));
    const settings = createSettingsStore({ settingsPath, characters: store });
    assert.equal(settings.getSettings().pocketTts.voice, voice.pocket);
    assert.deepEqual(JSON.parse(fs.readFileSync(firstPath)), oldFirst);
    assert.equal(Object.hasOwn(settings.getSettings(), 'ttsBackend'), false);
    assert.equal(Object.hasOwn(settings.getSettings(), 'voice'), false);
    settings.updateSettings({ pocketTts: { voice: 'http://lan-host:3000/voices/new.safetensors' } });
    assert.equal(settings.getSettings().pocketTts.voice, 'http://lan-host:3000/voices/new.safetensors');
    assert.equal(settings.getSettings().pocketTts.baseUrl, 'http://localhost:8000');
    assert.equal(store.readCharacter(first.id).voice.pocket, 'http://lan-host:3000/voices/new.safetensors');
    settings.updateSettings({ currentCharacter: second.id });
    assert.equal(settings.getSettings().pocketTts.voice, '');
    settings.updateSettings({ pocketTts: { voice: 'second.safetensors' } });
    assert.deepEqual(JSON.parse(fs.readFileSync(secondPath)).voice, { pocket: 'second.safetensors' });
    settings.updateSettings({ currentCharacter: first.id });
    assert.deepEqual(JSON.parse(fs.readFileSync(firstPath)).voice, { pocket: 'http://lan-host:3000/voices/new.safetensors' });
    assert.equal(settings.getSettings().pocketTts.voice, 'http://lan-host:3000/voices/new.safetensors');
    settings.updateSettings({ currentCharacter: second.id });
    assert.equal(settings.getSettings().pocketTts.voice, 'second.safetensors');
    assert.equal(settings.getSettings().pocketTts.streaming, true);
    assert.equal(settings.getSettings().pocketTts.quantization, 'int8');
    settings.updateSettings({ currentCharacter: 'base.vrm' });
    assert.equal(settings.getSettings().pocketTts.voice, 'global.safetensors');
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(settingsPath)), 'ttsBackend'), false);
});

test('character context is fresh for each call and leaves saved messages unchanged', () => {
    const messages = [{ role: 'system', content: 'The available animations are: hello, spin.' },
        { role: 'user', content: 'Hi' }];
    const character = { id: 'profile', name: 'Hsin', personality: 'Speak softly.', legacy: false,
        animations: [{ name: 'wave' }, { name: 'idle_rest' }] };
    const result = withCharacterContext(messages, 'profile', () => character);
    assert.match(result[0].content, /hello, spin, wave/);
    assert.match(result[0].content, /You are Hsin/);
    assert.match(result[0].content, /Speak softly/);
    assert.doesNotMatch(result[0].content, /idle_rest/);
    assert.equal(messages[0].content, 'The available animations are: hello, spin.');
});

test('removing a selected companion restores another profile and preserves shared files and user data', t => {
    const { root, charactersDir, voicesDir, store } = fixture(t);
    fs.writeFileSync(path.join(charactersDir, 'base.vrm'), 'shared-model');
    fs.writeFileSync(path.join(voicesDir, 'Hsin.safetensors'), 'shared-voice');
    const id = randomUUID(), directory = store.directoryFor(id);
    fs.mkdirSync(path.join(directory, 'animations'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'model.vrm'), 'owned-model');
    fs.writeFileSync(path.join(directory, 'animations', 'wave.json'), '{}');
    const first = store.createCharacter({ id, name: 'First', model: 'model.vrm', voice });
    const next = store.createCharacter({ name: 'Next', legacyFile: 'base.vrm',
        voice: { backend: 'kokoro', kokoro: 'af_sky', pocket: '' } });
    const settings = createSettingsStore({ settingsPath: path.join(root, 'settings.json'), characters: store });
    settings.updateSettings({ currentCharacter: first.id, backgroundColor: '#123456', pocketTts: { streaming: true } });
    for (const file of ['memory.db', 'conversations.db']) fs.writeFileSync(path.join(root, file), 'user-data');
    const updated = settings.removeCharacter(first.id);
    assert.equal(updated.currentCharacter, next.id);
    assert.equal(updated.character.id, next.id);
    assert.equal(updated.pocketTts.voice, '');
    assert.equal(updated.backgroundColor, '#123456');
    assert.equal(updated.pocketTts.streaming, true);
    assert.equal(fs.existsSync(directory), false);
    assert.equal(store.listCharacters().some(character => character.id === first.id), false);
    assert.equal(fs.readFileSync(path.join(charactersDir, 'base.vrm'), 'utf8'), 'shared-model');
    assert.equal(fs.readFileSync(path.join(voicesDir, 'Hsin.safetensors'), 'utf8'), 'shared-voice');
    for (const file of ['memory.db', 'conversations.db']) assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'user-data');
});

test('shared VRMs cannot be removed; inactive removal and the last selection stay consistent', t => {
    const { root, charactersDir, store } = fixture(t);
    fs.writeFileSync(path.join(charactersDir, 'base.vrm'), 'model');
    const companion = store.createCharacter({ name: 'Saved', legacyFile: 'base.vrm', voice });
    const settings = createSettingsStore({ settingsPath: path.join(root, 'settings.json'), characters: store });
    settings.updateSettings({ currentCharacter: 'base.vrm' });
    assert.throws(() => settings.removeCharacter('base.vrm'), { status: 409 });
    assert.equal(settings.getSettings().currentCharacter, 'base.vrm');
    settings.removeCharacter(companion.id);
    assert.equal(settings.getSettings().currentCharacter, 'base.vrm');
    assert.equal(fs.existsSync(path.join(charactersDir, 'base.vrm')), true);
    const updated = settings.removeCharacter('base.vrm');
    assert.equal(updated.currentCharacter, null);
    assert.equal(updated.character, null);
    assert.deepEqual(store.listCharacters(), []);
    assert.equal(store.listRemoved().length, 2); // profile and source both recoverable
    assert.throws(() => settings.removeCharacter('base.vrm'), { status: 404 });
});

test('failed removal restores the original selection without changing profile voices', t => {
    const { root, charactersDir, store } = fixture(t);
    fs.writeFileSync(path.join(charactersDir, 'base.vrm'), 'model');
    const first = store.createCharacter({ name: 'First', legacyFile: 'base.vrm', voice });
    const second = store.createCharacter({ name: 'Second', legacyFile: 'base.vrm', voice: { pocket: 'second.safetensors' } });
    const settings = createSettingsStore({ settingsPath: path.join(root, 'settings.json'),
        characters: { ...store, removeCharacter: () => { throw new Error('File is locked.'); } } });
    settings.updateSettings({ currentCharacter: first.id });
    const before = settings.getSettings();
    assert.throws(() => settings.removeCharacter(first.id), /File is locked/);
    assert.deepEqual(settings.getSettings(), before);
    assert.deepEqual(store.readCharacter(first.id).voice, voice);
    assert.equal(store.readCharacter(second.id).voice.pocket, 'second.safetensors');
});

test('removal rejects traversal and junctions outside the character library', t => {
    const { root, store } = fixture(t);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.vrm'), 'keep');
    assert.throws(() => store.removeCharacter('../outside/keep.vrm'), { status: 400 });
    assert.throws(() => store.removeCharacter(randomUUID()), { status: 404 });
    const id = randomUUID();
    fs.symlinkSync(outside, store.directoryFor(id), 'junction');
    assert.throws(() => store.removeCharacter(id), { status: 400 });
    assert.equal(fs.readFileSync(path.join(outside, 'keep.vrm'), 'utf8'), 'keep');
});
