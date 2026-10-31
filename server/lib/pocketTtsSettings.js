const { precision } = require('./pocketTtsPrecision');
const { withPocketTtsLock } = require('./pocketTtsQueue');

// A precision change is committed only after the selected model is ready.
// Reload failure restores the former service mode and leaves saved settings alone.
async function savePocketSettings(patch, { getSettings, updateSettings, service }) {
    if (!Object.hasOwn(patch.pocketTts || {}, 'quantization')) return updateSettings(patch);
    precision({ pocketTts: patch.pocketTts });
    return withPocketTtsLock(async () => {
        const before = getSettings();
        const target = { ...before, ttsBackend: 'pocket-tts',
            pocketTts: { ...before.pocketTts, ...patch.pocketTts } };
        if (precision(before) === precision(target) && before.pocketTts?.baseUrl === target.pocketTts.baseUrl)
            return updateSettings(patch);
        if (!service) throw Object.assign(new Error('Restart the companion backend to enable precision changes.'), { status: 503 });
        try {
            const state = await service.configure(target);
            if (state.status !== 'ready') throw new Error(state.message || 'Pocket TTS could not load the selected precision.');
            return updateSettings(patch);
        } catch (error) {
            const restored = await service.configure({ ...before, ttsBackend: 'pocket-tts' });
            if (restored.status !== 'ready') error.message += ' The previous voice model could not be restored; check the voice service.';
            throw error;
        }
    });
}
module.exports = { savePocketSettings };
