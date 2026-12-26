// Output space applies to every chat provider; reasoning/sampling remain
// OpenRouter-specific. One saved field owns the displayed/requested token limit.
const MODES = new Set(['default', 'off', 'auto', 'effort', 'budget']);
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
function invalid(message) { throw Object.assign(new Error(message), { status: 400 }); }
function validateTuning(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Invalid OpenRouter tuning.');
    const result = { reasoningMode: value.reasoningMode ?? 'default', reasoningEffort: value.reasoningEffort ?? 'medium' };
    if (!MODES.has(result.reasoningMode) || !EFFORTS.has(result.reasoningEffort)) invalid('Choose a valid OpenRouter thinking mode and effort.');
    for (const [key, min, max, integer] of [['reasoningBudget', 1, Infinity, true], ['maxTokens', 1, Infinity, true], ['temperature', 0, 2, false], ['topP', 0, 1, false]]) {
        const n = value[key];
        if (n === undefined || n === null) continue;
        if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) invalid(`Invalid OpenRouter ${key}.`);
        result[key] = n;
    }
    if (result.reasoningMode === 'budget' && (!result.reasoningBudget || !result.maxTokens || result.maxTokens <= result.reasoningBudget)) invalid('Set a total output limit greater than the thinking token budget.');
    return result;
}
function isOpenRouter(url) {
    try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'openrouter.ai'; } catch { return false; }
}
function chatTuning(config) {
    const saved = config.llm?.providers?.[config.llm.provider]?.openRouter;
    if (!saved) return {};
    const value = validateTuning(saved), result = {};
    if (value.maxTokens !== undefined) result.max_tokens = value.maxTokens;
    if (config.llm.provider !== 'custom' || !isOpenRouter(config.AI_API_URL)) return result;
    if (value.temperature !== undefined) result.temperature = value.temperature;
    if (value.topP !== undefined) result.top_p = value.topP;
    switch (value.reasoningMode) {
    case 'off': result.reasoning = { enabled: false }; break;
    case 'auto': result.reasoning = { enabled: true }; break;
    case 'effort': result.reasoning = { effort: value.reasoningEffort }; break;
    case 'budget': result.reasoning = { max_tokens: value.reasoningBudget }; break;
    }
    return result;
}
// Providers stream each structured reasoning block in fragments. Preserve IDs,
// signatures and encrypted data for subsequent tool calls, never as spoken text.
function appendReasoning(blocks, incoming) {
    if (!Array.isArray(incoming)) return;
    for (const part of incoming) {
        if (!part || typeof part !== 'object') continue;
        const index = Number.isInteger(part.index) ? part.index : 0;
        const block = blocks.find(b => b.index === index);
        if (!block) { blocks.push({ ...part, index }); continue; }
        for (const [key, value] of Object.entries(part)) {
            if (['text', 'summary', 'data'].includes(key) && typeof value === 'string') block[key] = (block[key] || '') + value;
            else block[key] = value;
        }
    }
}
module.exports = { validateTuning, chatTuning, appendReasoning };
