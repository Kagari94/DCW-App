const { writeJsonAtomic } = require('./lib/atomicJson');
// ============================================
// server/settings.js — persistent runtime settings, overriding config.js defaults
// ============================================
const fs = require('fs');
const path = require('path');
const defaults = require('./config.js');
const characterStore = require('./lib/characters.js');

const SETTINGS_PATH = path.join(__dirname, 'data', 'settings.json');

// Computes the actual fields toolCallLoop.js / the /models route read
// (AI_API_URL, MODEL_NAME, API_KEY, CA_CERT_PATH) from whichever provider
// is active. This is the ONLY place that needs to know multiple providers
// exist — everything downstream keeps reading four plain fields like before.
function deriveModelConfig(llm) {
    const providerId = llm?.provider || 'lmstudio';
    const cfg = llm?.providers?.[providerId] || {};

    if (providerId === 'openai') {
        return {
            AI_API_URL: 'https://api.openai.com/v1/chat/completions',
            MODEL_NAME: cfg.model || 'gpt-4o-mini',
            API_KEY: cfg.apiKey || '',
            CA_CERT_PATH: '', // public HTTPS endpoint — normal system trust store
        };
    }
    if (providerId === 'custom') {
        return {
            AI_API_URL: cfg.baseUrl || '',
            MODEL_NAME: cfg.model || '',
            API_KEY: cfg.apiKey || '',
            // Optional: path to a CA cert to pin for this endpoint (e.g.
            // Caddy's local CA root, for a LAN server behind self-signed
            // TLS). Left empty, this endpoint just uses the system trust
            // store like any other HTTPS call — set it when the custom
            // endpoint is on a LAN proxy with a self-signed cert.
            CA_CERT_PATH: cfg.caCertPath || '',
        };
    }
    // lmstudio (default) — no API key needed for a local server
    return {
        AI_API_URL: cfg.baseUrl || defaults.AI_API_URL,
        MODEL_NAME: cfg.model || defaults.MODEL_NAME,
        API_KEY: '',
        CA_CERT_PATH: '',
    };
}

function baseSeed() {
    return {
        automation: require('./lib/harness/settings').DEFAULTS,
        llm: {
            provider: 'lmstudio',
            providers: {
                lmstudio: { baseUrl: defaults.AI_API_URL, model: defaults.MODEL_NAME },
                openai: { apiKey: '', model: 'gpt-4o-mini' },
                custom: { baseUrl: '', apiKey: '', model: '', caCertPath: '' },
            },
        },
        // Derived from llm above — see deriveModelConfig. Kept as plain top-
        // level fields so every existing consumer (toolCallLoop.js, the
        // /models route) never needs to know providers exist at all.
        MODEL_NAME: defaults.MODEL_NAME,
        AI_API_URL: defaults.AI_API_URL,
        API_KEY: defaults.API_KEY || '',
        CA_CERT_PATH: '',

        // A single, always-on-if-enabled endpoint — NOT part of the
        // llm.providers switcher above, since this is a dedicated small
        // vision model running alongside (not instead of) the main chat
        // provider, not something the user picks between. See
        // routes/vision.js / lib/visionGatekeeper.js.
        cameraGatekeeper: {
            enabled: false,
            baseUrl: '',
            model: '',
            apiKey: '',
            caCertPath: '',
        },

        stockMonitor: require('./lib/stocks/config').DEFAULTS,
        currentCharacter: null,
        backgroundColor: '#1a1a1a',
        lighting: {
            key: { color: '#ffd5aa', intensity: 1.2 },
            fill: { color: '#aaaaff', intensity: 0.6 },
            rim: { color: '#8888aa', intensity: 0.6 },
            ambient: { color: '#404040', intensity: 0.4 },
        },
        voiceInput: {
            enabled: false,
            mode: 'push-to-talk',
            wakeWord: 'hey assistant',
            whisperModel: 'Xenova/whisper-base.en',
            wakeWordPollModel: 'Xenova/whisper-tiny.en',
        },
        pocketTts: {
            baseUrl: 'http://localhost:8000',
            voice: '',
            streaming: false,
            quantization: 'full',
        },
        webSearch: {
            provider: 'searxng', // self-hosted, no key/card needed — see web.js
            searxngUrl: 'http://localhost:8888',
        },
        fileAccess: {
            rootPath: '',
        },
        // Desktop roaming's behaviour model: a provider from llm.providers plus
        // its own (small) model name. 'off' = the app's local picker only.
        roaming: { provider: 'off', model: '' },
    };
}

// ---- Secrets stay on the server ----
// Saved API keys and tokens are only used by the backend (inference, vision,
// Pi service). HTTP responses carry '' plus a "<field>Set" flag instead, so a
// leaked app token or a future remote client cannot read them back. On save,
// an empty value keeps the stored secret (clients never hold it), and
// "<field>Clear: true" removes it explicitly.
const TOP_LEVEL_SECRETS = ['API_KEY', 'PI_APP_TOKEN'];
function redactField(object, field) {
    if (!object || typeof object !== 'object' || !Object.hasOwn(object, field)) return;
    object[`${field}Set`] = Boolean(object[field]);
    object[field] = '';
}
function publicSettings(settings) {
    const out = structuredClone(settings);
    for (const provider of Object.values(out.llm?.providers || {})) redactField(provider, 'apiKey');
    redactField(out.cameraGatekeeper, 'apiKey');
    redactField(out.webSearch, 'apiKey');
    for (const key of TOP_LEVEL_SECRETS) redactField(out, key);
    // remote = the behaviour model's summary would leave this PC (UI notice).
    const roaming = require('./lib/roaming/behaviour');
    out.roaming = { ...roaming.sanitiseRoamingSetting(out.roaming),
        remote: Boolean(roaming.behaviourConfig(settings)?.remote) };
    return out;
}
function keepSecret(patch, current, field = 'apiKey') {
    if (!patch || typeof patch !== 'object') return patch;
    const next = { ...patch };
    const clear = next[`${field}Clear`] === true;
    delete next[`${field}Clear`];
    delete next[`${field}Set`];
    if (clear) next[field] = '';
    else if (next[field] === '' && current?.[field]) delete next[field]; // merge keeps the stored one
    return next;
}

function createSettingsStore({ settingsPath = SETTINGS_PATH, characters = characterStore } = {}) {
    const { readCharacter, updateCharacter, voiceFromSettings, profileVoiceSettings } = characters;
    function ensureSettingsFile() {
        const dir = path.dirname(settingsPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        if (!fs.existsSync(settingsPath)) {
            writeJsonAtomic(settingsPath, baseSeed());
        }
    }

    function getSettings() {
        ensureSettingsFile();
        const overrides = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        // Brave Search was retired; its key has no remaining use. Remove it from
        // disk once rather than keep returning an unredacted secret to clients.
        if (overrides.webSearch && Object.hasOwn(overrides.webSearch, 'apiKey')) {
            delete overrides.webSearch.apiKey;
            writeJsonAtomic(settingsPath, overrides);
        }
        const seed = baseSeed();
        const settings = { ...defaults, ...seed, ...overrides };
        // Ignore retired synthesis fields in existing settings. The remaining
        // Pocket settings already carry the user's output, streaming and precision.
        delete settings.ttsBackend;
        delete settings.voice;
        const { registerSecret } = require('./lib/diagnostic-logs.cjs');
        registerSecret(settings.API_KEY);
        for (const provider of Object.values(settings.llm?.providers || {})) registerSecret(provider?.apiKey);
        settings.pocketTts = { ...seed.pocketTts, ...overrides.pocketTts };
        settings.stockMonitor = require('./lib/stocks/config').validateMonitor(overrides.stockMonitor);
        let character = null;
        try { character = readCharacter(settings.currentCharacter); }
        catch (error) { console.warn(`Selected character unavailable: ${error.message}`); }
        return { ...profileVoiceSettings(settings, character), character };
    }

    function updateSettings(partial) {
        ensureSettingsFile();
        const current = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        // Top-level secrets come from config/derivation, never from a client echo.
        partial = { ...partial };
        for (const key of TOP_LEVEL_SECRETS) {
            delete partial[`${key}Set`];
            if (partial[key] === '') delete partial[key];
        }
        let merged = { ...current, ...partial };
        delete merged.ttsBackend;
        delete merged.voice;
        if (merged.webSearch?.apiKey !== undefined) {
            merged.webSearch = { ...merged.webSearch };
            delete merged.webSearch.apiKey;
        }
        if (Object.prototype.hasOwnProperty.call(partial, 'automation')) {
            merged.automation = require('./lib/harness/settings').validate(partial.automation, current.automation);
        }
        if (Object.prototype.hasOwnProperty.call(partial, 'roaming')) {
            merged.roaming = require('./lib/roaming/behaviour').sanitiseRoamingSetting({ ...(current.roaming || {}), ...(partial.roaming || {}) });
        }
        if (Object.prototype.hasOwnProperty.call(partial, 'stockMonitor')) {
            merged.stockMonitor = require('./lib/stocks/config').validateMonitor(current.stockMonitor, partial.stockMonitor);
        }

        // llm needs a deeper merge than the shallow spread above — otherwise
        // saving one provider's field (or switching the active provider) would
        // silently wipe out every other provider's remembered settings, since
        // `partial.llm.providers` only ever contains the one provider actually
        // being edited.
        if (partial.llm) {
            merged.llm = { ...(current.llm || {}), ...partial.llm };
            if (partial.llm.providers) {
                const mergedProviders = { ...(current.llm?.providers || {}) };
                for (const key of Object.keys(partial.llm.providers)) {
                    const patch = keepSecret(partial.llm.providers[key], current.llm?.providers?.[key]);
                    if (Object.prototype.hasOwnProperty.call(patch, 'openRouter')) {
                        patch.openRouter = require('./lib/openRouterTuning').validateTuning(patch.openRouter);
                    }
                    mergedProviders[key] = {
                        ...(current.llm?.providers?.[key] || {}),
                        ...patch,
                    };
                }
                merged.llm.providers = mergedProviders;
            }
            merged = { ...merged, ...deriveModelConfig(merged.llm) };
        }

        // Same reasoning as `llm` above — cameraGatekeeper is a nested object,
        // and the header icon toggle sends only { enabled } while the Settings
        // panel's fields send other keys separately; a shallow top-level
        // spread would let either one silently wipe out the other's fields.
        if (partial.cameraGatekeeper) {
            merged.cameraGatekeeper = { ...(current.cameraGatekeeper || {}),
                ...keepSecret(partial.cameraGatekeeper, current.cameraGatekeeper) };
        }
        if (partial.pocketTts) {
            merged.pocketTts = { ...(current.pocketTts || {}), ...partial.pocketTts };
            require('./lib/pocketTtsPrecision').precision(merged);
        }

        // A profile owns its voice. Keep the legacy global voice as the fallback
        // for loose VRMs, while other Pocket settings remain shared.
        const selected = merged.currentCharacter;
        const character = selected && readCharacter(selected);
        let profileVoice;
        if (character && !character.legacy) {
            if (Object.hasOwn(partial.pocketTts || {}, 'voice')) profileVoice = voiceFromSettings(partial);
            merged.pocketTts = { ...merged.pocketTts, voice: current.pocketTts?.voice || '' };
        }

        // Settings and character manifests are separate files. Each publish is
        // atomic. If the settings write fails, restore the former profile voice.
        if (profileVoice) updateCharacter(character.id, { voice: profileVoice });
        try {
            if (JSON.stringify(current) !== JSON.stringify(merged)) writeJsonAtomic(settingsPath, merged);
        } catch (error) {
            if (profileVoice) {
                try { updateCharacter(character.id, { voice: character.voice }); }
                catch (restoreError) { throw new AggregateError([error, restoreError], 'Settings could not be saved and the previous profile voice could not be restored.'); }
            }
            throw error;
        }
        return getSettings();
    }

    function removeCharacter(id) {
        const current = getSettings();
        const selected = current.currentCharacter === id;
        if (selected) {
            const remaining = characters.listCharacters().filter(character => character.id !== id);
            const next = remaining.find(character => !character.legacy) || remaining[0];
            // Save the fallback first so a failed settings write cannot delete the
            // selected companion and leave a dangling selection.
            updateSettings({ currentCharacter: next?.id || null });
        }
        try { characters.removeCharacter(id); }
        catch (error) {
            if (selected) updateSettings({ currentCharacter: id });
            throw error;
        }
        return getSettings();
    }

    return { getSettings, updateSettings, removeCharacter };
}

module.exports = { ...createSettingsStore(), createSettingsStore, publicSettings };
