// ============================================
// server/routes/settings.js — settings, model list, character list, VRM upload
// ============================================
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const crypto = require('node:crypto');
const { getSettings, updateSettings, publicSettings } = require('../settings.js');
const { animationFile, directoryFor, readCharacter, listCharacters,
    createCharacter, updateCharacter, voiceFromSettings } = require('../lib/characters.js');
const CONFIG = require('../config.js');
const { getHttpsAgent } = require('../lib/httpAgents.js');

const router = express.Router();
router.use(require('./outfits'));

// ---- GET/POST current settings ----
// Responses never include saved keys/tokens; see publicSettings in settings.js.
router.get('/settings', (req, res) => {
    res.json(publicSettings(getSettings()));
});

router.post('/settings', async (req, res) => {
    if (req.body.fileAccess?.rootPath) {
        const candidate = req.body.fileAccess.rootPath;
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
            return res.status(400).json({ error: `"${candidate}" doesn't exist or isn't a folder.` });
        }
    }

    try {
        const before = getSettings();
        const updated = await require('../lib/pocketTtsSettings').savePocketSettings(req.body,
            { getSettings, updateSettings, service: req.app.locals.localVoice });
        if (req.body.stockMonitor) {
            require('../lib/stocks/service').getStockService().changed();
            require('../lib/heartbeat/scheduler').refreshHeartbeat('stock-monitor');
        }
        const inferenceSettings = config => JSON.stringify([
            config.AI_API_URL, config.MODEL_NAME, config.API_KEY, config.CA_CERT_PATH,
        ]);
        if (inferenceSettings(before) !== inferenceSettings(updated)) {
            require('../lib/memory/index.js').resumeMemoryJobs();
            require('../lib/stocks/service').getStockService().retryFailed();
        }
        res.json(publicSettings(updated));
    }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});

// Known-good OpenAI API model ids as of when this list was last updated —
// OpenAI ships new models often (confirmed: several new releases in just
// the few months before this was written), so this WILL go stale. The
// client always shows a plain text field alongside this list for exactly
// that reason — never treat this as the only way to pick a model.
const OPENAI_CURATED_MODELS = [
    'gpt-4o', 'gpt-4o-mini',
    'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano',
    'o3', 'o3-mini', 'o4-mini',
    'gpt-5', 'gpt-5-mini', 'gpt-5-nano',
];

// ---- List available LLM models ----
// Accepts optional ?provider=/&baseUrl= query overrides (and a typed key in the
// X-Provider-Api-Key header, so keys stay out of URLs and logs) so the
// settings UI can preview a provider's model list WHILE it's being edited,
// before the user has clicked Apply and actually saved anything.
const endpointKey = url => String(url || '').replace(/\/chat\/completions\/?$/, '').replace(/\/+$/, '').toLowerCase();
router.get('/models', async (req, res) => {
    const CONFIG = getSettings();
    const provider = req.query.provider || CONFIG.llm?.provider || 'lmstudio';

    if (provider === 'openai') {
        return res.json({ models: OPENAI_CURATED_MODELS, source: 'curated' });
    }

    const savedProviderCfg = CONFIG.llm?.providers?.[provider] || {};
    const savedBaseUrl = savedProviderCfg.baseUrl || (provider === 'lmstudio' ? CONFIG.AI_API_URL : '');
    const baseUrlRaw = req.query.baseUrl || savedBaseUrl;
    // The saved key only ever goes to the saved endpoint. An overridden baseUrl
    // must bring its own key; otherwise any request could name a host and
    // receive the stored credential as a Bearer token.
    const typedKey = req.get('x-provider-api-key');
    const sameEndpoint = endpointKey(baseUrlRaw) === endpointKey(savedBaseUrl);
    const apiKey = typedKey ?? (sameEndpoint ? savedProviderCfg.apiKey || '' : '');
    // Not exposed as an override (unlike baseUrl/apiKey above) — the CA
    // cert is a machine-local trust setting, not something that makes sense
    // to preview ad hoc from the UI. Always comes from the saved setting.
    const caCertPath = savedProviderCfg.caCertPath || '';

    if (!baseUrlRaw) {
        return res.status(400).json({ error: 'No base URL configured for this provider yet.', models: [] });
    }

    try {
        const baseUrl = baseUrlRaw.replace(/\/chat\/completions\/?$/, '');
        const response = await axios.get(`${baseUrl}/models`, {
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
            timeout: 5000, // fail fast instead of hanging when the server is unreachable/closed
            httpsAgent: getHttpsAgent(caCertPath),
            proxy: false,
        });
        const models = response.data.data?.map(m => m.id) ?? [];
        res.json({ models, source: 'live' });
    } catch (error) {
        console.error('❌ Failed to fetch models:', error.message);
        res.status(503).json({ error: 'Could not reach AI server to list models.', models: [] });
    }
});

// ---- List available VRM character files ----
router.get('/characters', (req, res) => {
    try {
        res.json({ characters: listCharacters() });
    } catch (error) {
        console.error('❌ Failed to list characters:', error.message);
        res.status(500).json({ error: 'Could not list characters.', characters: [] });
    }
});

router.post('/characters/prepared', (req, res) => {
    try {
        const existing = listCharacters().find(c => c.preparedKey === req.body.preparedKey);
        if (existing) return res.status(409).json({ error:'This model already has a personality profile.' });
        const character = createCharacter({preparedKey:req.body.preparedKey, name:req.body.name, personality:req.body.personality || '', voice:voiceFromSettings(getSettings())});
        res.status(201).json({character});
    } catch (error) { res.status(error.status || 500).json({error:error.message}); }
});

router.post('/characters/from-existing', (req, res) => {
    try {
        const existing = readCharacter(req.body.existingFile);
        if (!existing?.legacy) return res.status(400).json({ error: 'Select an existing VRM file.' });
        const character = createCharacter({
            name: req.body.name || existing.name,
            personality: req.body.personality || '',
            legacyFile: existing.id,
            voice: voiceFromSettings(getSettings()),
        });
        res.status(201).json({ character });
    } catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});

router.patch('/characters/:id', (req, res) => {
    try { res.json({ character: updateCharacter(req.params.id, req.body) }); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});

// ---- Upload a new VRM file ----
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        try {
            req.characterId = crypto.randomUUID();
            const directory = directoryFor(req.characterId);
            fs.mkdirSync(directory, { recursive: true });
            cb(null, directory);
        } catch (error) { cb(error); }
    },
    filename: (req, file, cb) => cb(null, 'model.vrm'),
});

const upload = multer({
    storage,
    fileFilter: (req, file, cb) => {
        if (!file.originalname.toLowerCase().endsWith('.vrm')) {
            return cb(new Error('Only .vrm files are allowed'));
        }
        cb(null, true);
    },
    limits: { fileSize: 500 * 1024 * 1024 },
});

router.post('/characters/upload', upload.single('vrm'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded, or it was rejected (must be .vrm).' });
    }
    try {
        const character = createCharacter({
            id: req.characterId,
            name: req.body.name || path.parse(path.basename(req.file.originalname)).name,
            personality: req.body.personality || '',
            model: 'model.vrm',
            voice: voiceFromSettings(getSettings()),
        });
        res.status(201).json({ character });
    } catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});

const animationUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => {
            try {
                const directory = path.join(directoryFor(req.params.id), 'animations');
                if (!fs.existsSync(path.join(directoryFor(req.params.id), 'character.json'))) return cb(new Error('Character not found.'));
                fs.mkdirSync(directory, { recursive: true });
                cb(null, directory);
            } catch (error) { cb(error); }
        },
        filename: (req, file, cb) => {
            const name = path.basename(file.originalname);
            if (name !== file.originalname || !animationFile(name)) return cb(new Error('Only .vrma and .json animations are allowed.'));
            cb(null, name);
        },
    }),
    limits: { fileSize: 100 * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(null, animationFile(file.originalname) && path.basename(file.originalname) === file.originalname),
});

router.post('/characters/:id/animations/upload', animationUpload.single('animation'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Select a .vrma or .json animation.' });
    try { res.status(201).json({ character: readCharacter(req.params.id) }); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});

router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const badUpload = error instanceof multer.MulterError || /Only .+ files are allowed|Character not found/.test(error.message);
    res.status(error.status || (badUpload ? 400 : 500)).json({ error: error.message });
});

module.exports = router;
