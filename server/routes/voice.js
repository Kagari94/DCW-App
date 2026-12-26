// Pocket TTS output and Whisper transcription.
const express = require('express');
const axios = require('axios');
const fs = require('node:fs');
const path = require('path');
const multer = require('multer');
const { getSettings } = require('../settings.js');
const { transcribe, whisperModel } = require('../lib/speechToText.js');
const { relayPocketStream } = require('../lib/pocketTtsStream.js');
const { withPocketTtsLock } = require('../lib/pocketTtsQueue.js');
const router = express.Router();
const { beginForeground } = require('../lib/memory/foreground');
router.use(['/voice', '/transcribe'], (req, res, next) => {
    const release = beginForeground();
    res.once('finish', release);
    res.once('close', release);
    next();
});

const POCKET_VOICES_DIR = path.join(__dirname, '../data/voices');
const SPEECH_TIMEOUT_MS = 60000;

// Saved voice URLs carry whatever hostname the page was opened from (a LAN
// address, a proxy name...). Pocket TTS runs beside the backend and /voices
// only answers direct local requests, so point it at loopback. Anything that
// is not one of our exported voice files passes through unchanged.
function localVoiceUrl(voice) {
    try {
        const url = new URL(voice);
        if (!url.pathname.startsWith('/voices/')) return voice;
        const name = decodeURIComponent(url.pathname.slice('/voices/'.length));
        if (name !== path.basename(name) || !fs.existsSync(path.join(POCKET_VOICES_DIR, name))) return voice;
        return `http://127.0.0.1:${process.env.PORT || 3000}/voices/${encodeURIComponent(name)}`;
    } catch { return voice; }
}

// Both playback routes share Pocket's single-request model with precision reloads.
// The deadline starts when this request owns the model. Closing the client
// cancels both queued and active work, including a stream waiting on playback.
function speak(streaming) {
    return async (req, res) => {
        const { text } = req.body;
        if (typeof text !== 'string' || !text.trim()) {
            return res.status(400).json({ error: 'Text is required.' });
        }
        const client = new AbortController();
        const onClose = () => client.abort();
        res.once('close', onClose);
        let deadline;
        try {
            await withPocketTtsLock(async () => {
                client.signal.throwIfAborted();
                deadline = AbortSignal.timeout(SPEECH_TIMEOUT_MS);
                const signal = AbortSignal.any([client.signal, deadline]);
                const { baseUrl = 'http://localhost:8000', voice } = getSettings().pocketTts || {};
                const form = new URLSearchParams({ text });
                if (voice) form.set('voice_url', localVoiceUrl(voice));
                const upstream = await axios.post(baseUrl.replace(/\/+$/, '') + '/tts', form, {
                    responseType: streaming ? 'stream' : 'arraybuffer',
                    signal,
                });
                if (streaming) return relayPocketStream(upstream.data, res, signal);
                res.type('audio/wav').send(Buffer.from(upstream.data));
            });
        } catch (error) {
            if (client.signal.aborted) return;
            const timedOut = deadline?.aborted;
            // Axios errors include the request form and may contain private text.
            console.error('Pocket TTS request failed', timedOut ? 'timeout' : error.code || error.name);
            if (res.headersSent) return res.destroy();
            const detail = [400, 422].includes(error.response?.status) ? ' Check the selected voice in Voice settings.' : ' Check the voice service status.';
            res.status(timedOut ? 504 : 502).json({
                error: timedOut ? 'Pocket TTS did not finish in time.' : 'Pocket TTS could not generate speech.' + detail,
            });
        } finally {
            res.off('close', onClose);
        }
    };
}

router.post('/voice', speak(false));
router.post('/voice/stream', speak(true));

const voiceUploadStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        if (!fs.existsSync(POCKET_VOICES_DIR)) fs.mkdirSync(POCKET_VOICES_DIR, { recursive: true });
        cb(null, POCKET_VOICES_DIR);
    },
    filename: (req, file, cb) => cb(null, file.originalname),
});

const uploadVoice = multer({
    storage: voiceUploadStorage,
    fileFilter: (req, file, cb) => {
        if (!file.originalname.toLowerCase().endsWith('.safetensors')) {
            return cb(new Error('Only .safetensors files are allowed'));
        }
        cb(null, true);
    },
    limits: { fileSize: 200 * 1024 * 1024 },
});

router.post('/pocket-voices/upload', (req, res) => uploadVoice.single('voice')(req, res, error => {
    if (error) return res.status(400).json({ error: error.message });
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded, or it was rejected (must be .safetensors).' });
    }
    res.json({ filename: req.file.filename });
}));

// ---- List locally exported Pocket TTS voice files ----
router.get('/pocket-voices', (req, res) => {
    try {
        if (!fs.existsSync(POCKET_VOICES_DIR)) return res.json({ voices: [] });
        const files = fs.readdirSync(POCKET_VOICES_DIR)
            .filter(f => f.toLowerCase().endsWith('.safetensors'));
        res.json({ voices: files });
    } catch (error) {
        res.status(500).json({ error: 'Could not list pocket-tts voices.', voices: [] });
    }
});

// ---- Speech-to-text (Whisper via transformers.js) ----
// Audio arrives already resampled to 16kHz mono WAV by the client
// (client/src/utils/audioCapture.js) — kept in memory only, never written to
// disk, since these are short ephemeral clips rather than something worth
// persisting like chat attachments.
const uploadAudio = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB ceiling — generous for a short clip
});

router.post('/transcribe', uploadAudio.single('audio'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No audio uploaded.' });

    try {
        const CONFIG = getSettings();
        // `model` is an optional per-request override (multer parses non-file
        // multipart fields into req.body too) — wake-word mode uses this to
        // pick a cheap model for background polling chunks vs. the main
        // configured model for the actual command chunk. Falls back to the
        // settings default (used by push-to-talk, which never overrides it).
        const modelName = whisperModel(CONFIG.voiceInput, req.body.model);
        const text = await transcribe(req.file.buffer, modelName);
        res.json({ text });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ error: error.message });
        console.error('❌ Transcription Error:', error);
        res.status(500).json({ error: `⚠️ Transcription Error: ${error.message}` });
    }
});

module.exports = router;
