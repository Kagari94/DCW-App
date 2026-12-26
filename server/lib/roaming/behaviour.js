// ============================================
// server/lib/roaming/behaviour.js — the desktop-roaming behaviour model
// ============================================
// The Unreal app builds and sanitises a coarse desktop summary (app names,
// window rectangles in % of the screen, idle bucket) and asks here what the
// character does next. This module adds no data of its own: the summary goes
// to the chosen model unchanged, and the answer is constrained to a fixed menu.
const ACTIONS = ['stroll', 'sit_on', 'peek', 'nap', 'watch_cursor', 'away', 'stay'];
const PROVIDERS = ['off', 'lmstudio', 'openai', 'custom'];
const LIMITS = { bytes: 6000, windows: 12, string: 60, gapMs: 30_000, timeoutMs: 10_000, maxTokens: 40 };
const SYSTEM = 'You choose what a small desktop character does next. Answer with the JSON object only.';

const fail = (code, message, status) => Object.assign(new Error(message), { code, ...(status && { status }) });
const badSummary = message => fail('bad_summary', message, 400);

// Defence in depth: the app already strips titles, paths and URLs. A summary
// that still carries one is refused rather than forwarded to a model.
function validateSummary(summary) {
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) throw badSummary('Summary must be an object.');
    if (!Array.isArray(summary.windows)) throw badSummary('Summary needs a windows list.');
    if (summary.windows.length > LIMITS.windows) throw badSummary(`At most ${LIMITS.windows} windows.`);
    const text = JSON.stringify(summary);
    if (Buffer.byteLength(text, 'utf8') > LIMITS.bytes) throw badSummary('Summary is too large.');
    const visit = value => {
        if (typeof value === 'string') {
            if (value.length > LIMITS.string || /[\\/]/.test(value) || value.includes('://')) throw badSummary('Summary strings may not hold paths, URLs or long text.');
        } else if (value && typeof value === 'object') for (const item of Object.values(value)) visit(item);
    };
    visit(summary);
}

function isLoopback(url) {
    try {
        const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
        return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
    } catch { return false; }
}

// Reuses the chosen chat provider's endpoint and key with the behaviour
// model's own name. Keys never leave the backend.
function behaviourConfig(settings) {
    const choice = settings?.roaming || {};
    const provider = PROVIDERS.includes(choice.provider) ? choice.provider : 'off';
    const model = typeof choice.model === 'string' ? choice.model.trim() : '';
    if (provider === 'off' || !model) return null;
    const cfg = settings?.llm?.providers?.[provider] || {};
    const url = provider === 'openai' ? 'https://api.openai.com/v1/chat/completions'
        : cfg.baseUrl || (provider === 'lmstudio' ? settings?.AI_API_URL || '' : '');
    if (!url) return null;
    return {
        AI_API_URL: url, MODEL_NAME: model,
        API_KEY: provider === 'lmstudio' ? '' : cfg.apiKey || '',
        CA_CERT_PATH: provider === 'custom' ? cfg.caCertPath || '' : '',
        remote: provider === 'openai' || !isLoopback(url),
    };
}

function sanitiseRoamingSetting(value) {
    const provider = PROVIDERS.includes(value?.provider) ? value.provider : 'off';
    const model = typeof value?.model === 'string' ? value.model.trim().slice(0, 200) : '';
    return { provider, model };
}

function decisionSchema() {
    return { type: 'json_schema', json_schema: { name: 'roaming_action', strict: true, schema: {
        type: 'object', additionalProperties: false, required: ['action', 'target'],
        properties: { action: { type: 'string', enum: ACTIONS }, target: { type: ['string', 'integer', 'null'] } },
    } } };
}

function parseDecision(content, windowCount) {
    let value;
    try { value = JSON.parse(String(content).trim()); } catch { throw fail('invalid', 'The behaviour model did not answer with JSON.'); }
    if (!value || typeof value !== 'object' || !ACTIONS.includes(value.action)) throw fail('invalid', 'The behaviour model chose an unknown action.');
    const window = Number.isInteger(value.target) && value.target >= 1 && value.target <= windowCount ? value.target : null;
    const word = typeof value.target === 'string' ? value.target : null;
    let target = null;
    if (value.action === 'sit_on') target = window;
    else if (value.action === 'stroll') target = ['left', 'right', 'floor'].includes(word) ? word : window;
    else if (value.action === 'peek') target = ['left', 'middle', 'right'].includes(word) ? word : null;
    else return { action: value.action, target: null };
    if (target === null) throw fail('invalid', 'The behaviour model chose an invalid target.');
    return { action: value.action, target };
}

const isTimeout = error => error?.code === 'ECONNABORTED' || error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timeout/i.test(error?.message || '');

function createRoamingDecider({ getSettings = require('../../settings').getSettings,
    callModel = require('../memory/llmClient').callLlm,
    beginBackground = require('../memory/foreground').tryBeginBackground, now = Date.now } = {}) {
    let lastAttempt = -Infinity;
    async function decide(summary) {
        validateSummary(summary);
        const config = behaviourConfig(getSettings());
        if (!config) throw fail('off', 'The behaviour model is off.');
        if (now() - lastAttempt < LIMITS.gapMs) throw fail('rate', 'Asked too soon after the previous decision.');
        const lease = beginBackground();
        if (!lease) throw fail('busy', 'A chat turn is running.');
        lastAttempt = now();
        try {
            const content = await callModel([
                { role: 'system', content: SYSTEM },
                { role: 'user', content: JSON.stringify(summary) },
            ], config, { signal: lease.signal, timeout: LIMITS.timeoutMs, maxTokens: LIMITS.maxTokens,
                recordMetrics: false, responseFormat: decisionSchema(), requestTuning: { temperature: 0.2 } });
            return { ...parseDecision(content, summary.windows.length), source: 'model' };
        } catch (error) {
            if (error.code === 'invalid') throw error;
            if (error.code === 'LLM_OUTPUT_TRUNCATED' || error.code === 'INVALID_MODEL_OUTPUT') throw fail('invalid', error.message);
            if (isTimeout(error)) throw fail('timeout', 'The behaviour model did not answer in time.');
            throw fail('unavailable', 'The behaviour model could not be reached.');
        } finally { lease.release(); }
    }
    return { decide };
}

module.exports = { ACTIONS, PROVIDERS, LIMITS, validateSummary, behaviourConfig, sanitiseRoamingSetting, decisionSchema, parseDecision, createRoamingDecider };
