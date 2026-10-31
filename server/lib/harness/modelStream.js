const { StringDecoder } = require('node:string_decoder');
const { appendReasoning } = require('../openRouterTuning');
const { modelOutputState, InvalidModelOutputError } = require('../modelOutput');

// Observe the provider SSE without changing the bytes delivered to Harness.
// Only public answer text is streamed to chat/TTS; reasoning remains replay data.
function modelStream({ delta = () => {}, complete = () => {} } = {}) {
    const decoder = new StringDecoder('utf8');
    let buffer = '', content = '', published = 0;
    const calls = new Map(), reasoning = [];
    function line(value) {
        if (!value.trim().startsWith('data:')) return;
        const data = value.trim().slice(5).trim();
        if (!data || data === '[DONE]') return;
        let event;
        try { event = JSON.parse(data); } catch { return; }
        const part = event.choices?.[0]?.delta;
        if (!part) return;
        appendReasoning(reasoning, part.reasoning_details);
        if (typeof part.content === 'string') {
            content += part.content;
            if (content.length > 512000) throw new Error('Model answer exceeded the chat size limit.');
            const state = modelOutputState(content);
            if (state === 'invalid') throw new InvalidModelOutputError();
            if (state === 'valid') { delta(content.slice(published)); published = content.length; }
        }
        for (const item of part.tool_calls || []) {
            const call = calls.get(item.index ?? 0) || { type: 'function', id: '', function: { name: '', arguments: '' } };
            if (item.id) call.id = item.id;
            if (item.function?.name) call.function.name += item.function.name;
            if (item.function?.arguments) call.function.arguments += item.function.arguments;
            calls.set(item.index ?? 0, call);
        }
    }
    return {
        feed(chunk) {
            buffer += decoder.write(chunk);
            if (buffer.length > 4 * 1024 * 1024) throw new Error('Model event exceeded the chat size limit.');
            const lines = buffer.split('\n'); buffer = lines.pop();
            for (const value of lines) line(value);
        },
        finish() {
            buffer += decoder.end();
            if (buffer.trim()) line(buffer);
            if (content.length > published) delta(content.slice(published));
            complete({ role: 'assistant', content: content || null,
                ...(calls.size ? { tool_calls: [...calls.values()] } : {}),
                ...(reasoning.length ? { reasoning_details: reasoning } : {}) });
        },
    };
}

module.exports = { modelStream };
