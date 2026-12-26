const { StringDecoder } = require('node:string_decoder');
const publicAnswer = require('../publicAnswer');
const { modelOutputState, InvalidModelOutputError } = require('../modelOutput');

// Observe the provider SSE without changing the bytes delivered to Harness.
// Only public answer text is streamed to chat/TTS; reasoning remains replay data.
function modelStream({ delta = () => {}, complete = () => {}, requireExpression = false, secret = '' } = {}) {
    const decoder = new StringDecoder('utf8');
    let buffer = '', content = '', published = 0, finishReason = '';
    const calls = new Map(), reasoning = { details: [] };
    function line(value) {
        if (!value.trim().startsWith('data:')) return;
        const data = value.trim().slice(5).trim();
        if (!data || data === '[DONE]') return;
        let event;
        try { event = JSON.parse(data); } catch { return; }
        if (event.error) {
            let message = String(event.error.message || 'The model provider reported a stream error.').slice(0, 4000);
            if (secret) message = message.replaceAll(secret, '[redacted]');throw Error(message);
        }
        finishReason = event.choices?.[0]?.finish_reason || finishReason;
        const part = event.choices?.[0]?.delta;
        if (!part) return;
        publicAnswer.collectReasoning(reasoning, part);
        const publicText = publicAnswer.answerDelta(part);
        if (publicText) {
            content += publicText;
            if (content.length > 512000) throw new Error('Model answer exceeded the chat size limit.');
            const state = modelOutputState(content);
            if (state === 'invalid') throw new InvalidModelOutputError();
            if (state === 'valid' && (!requireExpression || publicAnswer.tagged(content))) { delta(content.slice(published)); published = content.length; }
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
            const replay = publicAnswer.reasoningFields(reasoning);
            if (finishReason === 'length' && (calls.size || !content || requireExpression))
                throw new publicAnswer.IncompleteAnswerError('The model reached its output limit before finishing the answer. Increase the output limit or reduce thinking.');
            publicAnswer.validateAnswer(content, [...calls.values()], requireExpression, replay);
            if (modelOutputState(content) === 'invalid') throw new InvalidModelOutputError();
            if (content.length > published && modelOutputState(content) === 'valid' && (!requireExpression || publicAnswer.tagged(content))) delta(content.slice(published));
            complete({ role: 'assistant', content: content || null,
                ...(calls.size ? { tool_calls: [...calls.values()] } : {}),
                ...replay });
        },
    };
}

module.exports = { modelStream };
