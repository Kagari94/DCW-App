const DEFAULT_WHISPER_MODEL = 'Xenova/whisper-base.en';
const DEFAULT_WAKE_MODEL = 'Xenova/whisper-tiny.en';
const transcriberCache = new Map();

function inputError(message) {
    return Object.assign(new Error(message), { status: 400 });
}

function whisperModel(settings, override) {
    const command = settings?.whisperModel || DEFAULT_WHISPER_MODEL;
    const wake = settings?.wakeWordPollModel || DEFAULT_WAKE_MODEL;
    if (override && override !== command && override !== wake) {
        throw inputError('Select the transcription model in Voice input settings before using it.');
    }
    return override || command;
}

// Reuse the pending load as well as the initialized model. The app can
// alternate between the command and wake-word models without loading twice.
function loadTranscriber(modelName) {
    const existing = transcriberCache.get(modelName);
    transcriberCache.delete(modelName);
    const pending = existing || import('@huggingface/transformers')
        .then(({ pipeline }) => pipeline('automatic-speech-recognition', modelName))
        .catch(error => {
            if (transcriberCache.get(modelName) === pending) transcriberCache.delete(modelName);
            throw error;
        });
    transcriberCache.set(modelName, pending);
    if (transcriberCache.size > 4) transcriberCache.delete(transcriberCache.keys().next().value);
    return pending;
}

// Capture sends complete 16 kHz mono PCM. Check chunk bounds before allocating
// samples or loading Whisper. Buffered uploads have a known actual length.
function wavToFloat32(buffer) {
    const invalid = () => inputError('Expected a complete 16-bit, 16 kHz mono PCM WAV.');
    if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE')
        throw invalid();
    const end = buffer.readUInt32LE(4) + 8;
    if (end !== buffer.length) throw invalid();
    let formatValid = false;
    for (let offset = 12; offset + 8 <= end;) {
        const tag = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        const start = offset + 8;
        offset = start + size + size % 2;
        if (offset > end) throw invalid();
        if (tag === 'fmt ') {
            formatValid = size >= 16 && buffer.readUInt16LE(start) === 1 && buffer.readUInt16LE(start + 2) === 1 &&
                buffer.readUInt32LE(start + 4) === 16000 && buffer.readUInt16LE(start + 12) === 2 &&
                buffer.readUInt16LE(start + 14) === 16;
        } else if (tag === 'data') {
            if (!formatValid || !size || size % 2) throw invalid();
            const samples = new Float32Array(size / 2);
            for (let i = 0; i < samples.length; i++) {
                const sample = buffer.readInt16LE(start + i * 2);
                samples[i] = sample / (sample < 0 ? 0x8000 : 0x7fff);
            }
            return samples;
        }
    }
    throw invalid();
}

async function transcribe(wavBuffer, modelName) {
    const audioData = wavToFloat32(wavBuffer);
    const transcriber = await loadTranscriber(modelName);
    const output = await transcriber(audioData, { sampling_rate: 16000 });
    return output.text.trim();
}

module.exports = { transcribe, whisperModel, wavToFloat32 };
