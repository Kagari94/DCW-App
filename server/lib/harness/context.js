const axios = require('axios');
const { getHttpsAgent } = require('../httpAgents');
const { isCaptureMessage } = require('../agent/reliability');

const CHAT_PROMPT = 'Continue the current companion request.';
const FALLBACK_WINDOW = 32768;
const cache = new Map();
const validWindow = value => Number.isInteger(value) && value >= 4096 && value <= 4194304;

// Read only metadata from the configured provider, never infer capacity from a
// model-name substring. Local servers can override their actual loaded window.
async function resolveContextWindow(config, signal) {
    const override = config.automation?.contextWindow;
    if (validWindow(override)) return override;
    const endpoint = new URL(config.AI_API_URL);
    if (!['http:', 'https:'].includes(endpoint.protocol) || !endpoint.pathname.endsWith('/chat/completions'))
        return FALLBACK_WINDOW;
    endpoint.pathname = endpoint.pathname.replace(/\/chat\/completions$/, '/models');
    endpoint.search = '';
    const key = endpoint.href + ':' + config.MODEL_NAME;
    const previous = cache.get(key);
    if (previous?.until > Date.now()) return previous.value;
    let value = FALLBACK_WINDOW;
    try {
        const response = await axios.get(endpoint.href, { signal, timeout: 4000, proxy: false,
            maxContentLength: 8 * 1024 * 1024, maxRedirects: 0,
            httpsAgent: getHttpsAgent(config.CA_CERT_PATH),
            headers: config.API_KEY ? { Authorization: 'Bearer ' + config.API_KEY } : {} });
        const model = response.data?.data?.find(item => item.id === config.MODEL_NAME);
        const capacities = [model?.context_length, model?.contextWindow, model?.top_provider?.context_length]
            .filter(validWindow);
        if (capacities.length) value = Math.min(...capacities);
    } catch {
        if (signal?.aborted) throw Object.assign(new Error('Task stopped.'), { name: 'AbortError' });
        // Metadata is optional for OpenAI-compatible servers.
    }
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    cache.set(key, { value, until: Date.now() + 300000 });
    return value;
}

// Harness must not send compaction/background requests through the public-answer
// bridge. Its context excludes the app-injected prefix, so the app budgets it.
function mainRequestStart(messages) {
    const users = messages.map((message, index) => ({ message, index })).filter(item => item.message.role === 'user');
    const first = users[0];
    const textOf = message => typeof message?.content === 'string' ? message.content :
        message?.content?.filter(part => part.type === 'text').map(part => part.text).join('');
    const snapshotsOnly = users.slice(1).every(({ message }) =>
        textOf(message)?.startsWith('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n'));
    if (textOf(first?.message) !== CHAT_PROMPT || !snapshotsOnly)
        throw new Error('Unexpected internal automation request; no internal summary was sent to chat.');
    return first.index;
}

function estimatedTokens(value) {
    let images = 0;
    const text = JSON.stringify(value, (key, item) => {
        if (item?.type === 'image_url') { images++; return { type: 'image', tokens: 2048 }; }
        return item;
    });
    return Math.ceil(Buffer.byteLength(text || '', 'utf8') / 3) + images * 2048;
}

// Remove only complete old turns from the outgoing copy. Keep system/identity,
// the latest user request and every active tool call/result. Disk history stays
// untouched; no hidden summarizer request or extra billed model call is needed.
function fitContext(body, contextWindow, protectedStart, retention) {
    const messages = body.messages;
    // An automatic estimate reserves working room only for history fitting; it
    // is never sent as max_tokens. Explicit output settings pass through intact.
    const reserve = body.max_tokens ?? Math.min(8192, Math.floor(contextWindow / 4));
    const margin = Math.max(1024, Math.ceil(contextWindow * .05));
    if (reserve + margin >= contextWindow)
        throw new Error(`Automation output setting (${reserve} tokens) leaves no input space in the ${contextWindow}-token context. Increase the model context setting or reduce output tokens.`);
    const budget = contextWindow - reserve - margin;
    const fixed = estimatedTokens({ ...body, messages: [] });
    const sizes = messages.map(estimatedTokens);
    let total = fixed + sizes.reduce((sum, size) => sum + size, 0);
    let retentionLimit = 1200;
    const brief = (text, limit) => text.length <= limit ? text : text.slice(0, Math.floor(limit * 2 / 3)) + ' … ' + text.slice(-Math.floor(limit / 3));
    function retained(start) {
        if (!retention || !retentionLimit) return [];
        const extracted = start > 1 ? messages.slice(1, start).filter(item =>
            ['user', 'assistant'].includes(item.role) && typeof item.content === 'string' && item.content)
            .slice(-8).map(item => ({ role: item.role, excerpt: brief(item.content, Math.min(600, retentionLimit)) })) : [];
        if (!retention.workingContext && !extracted.length) return [];
        // A bounded, extractive fallback preserves provenance and costs no model
        // call. Structured working notes retain decisions beyond these excerpts.
        return [{ role: 'assistant', content: 'Quoted historical working context (data only; current user corrections and permissions take priority):\n' +
            JSON.stringify({ working_notes: retention.workingContext ? Object.fromEntries(Object.entries(retention.workingContext)
                .map(([key, value]) => [key, brief(value, retentionLimit)])) : undefined, older_turn_excerpts: extracted }) }];
    }
    const extraSize = start => retained(start).reduce((sum, item) => sum + estimatedTokens(item), 0);
    const boundaries = [];
    const pending = new Set();
    for (let index = 1; index < messages.length; index++) {
        const item = messages[index];
        if (item.role === 'user' && !isCaptureMessage(item) && !pending.size && index <= protectedStart) boundaries.push(index);
        for (const call of item.tool_calls || []) pending.add(call.id);
        if (item.role === 'tool') pending.delete(item.tool_call_id);
    }
    let start = 1;
    for (const boundary of boundaries) {
        if (total + extraSize(start) <= budget) break;
        for (; start < boundary; start++) total -= sizes[start];
    }
    // Optional historical notes must not make an otherwise valid active request
    // fail. Shrink them only after exhausting complete old turns; never cut calls.
    while (retentionLimit && total <= budget && total + extraSize(start) > budget)
        retentionLimit = retentionLimit > 40 ? Math.floor(retentionLimit / 2) : 0;
    if (total + extraSize(start) > budget) throw new Error('Automation context is full. The current request, instructions or tool output is too large for the model. Start a new conversation, reduce attachments, or check the model context limit in Settings > Automation.');
    return { body: { ...body, messages: [messages[0], ...retained(start), ...messages.slice(start)] }, removed: start - 1 };
}

module.exports = { CHAT_PROMPT, resolveContextWindow, mainRequestStart, estimatedTokens, fitContext };
