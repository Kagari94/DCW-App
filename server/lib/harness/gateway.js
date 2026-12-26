const http = require('node:http');
const crypto = require('node:crypto');
const axios = require('axios');
const { getHttpsAgent } = require('../httpAgents');
const { chatTuning } = require('../openRouterTuning');
const { modelStream } = require('./modelStream');
const { fitContext } = require('./context');
const { providerError } = require('./providerError');
const { consoleTools } = require('./schema');

function sameSecret(actual, expected) {
    const a = Buffer.from(actual || '');
    const b = Buffer.from('Bearer ' + expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readJson(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw new Error('Harness model request exceeded 2 MiB.');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// A per-task, authenticated loopback bridge. Actual provider credentials stay in
// the parent backend. This is not exposed as an app route or a general HTTP proxy.
async function createGateway({ config, key, signal, outfits, onRequest = () => {},
    tools, callTool, prepareRequest, onDelta, onAssistant, onAnswerFailure = () => {}, contextWindow = 32768, onContext = () => {},
    onModelAttempt = () => {} }) {
    let requests = 0;
    let announceReady;
    const ready = new Promise(resolve => { announceReady = resolve; });
    const sockets = new Set();
    const server = http.createServer(async (req, res) => {
        const json = (code, value) => {
            if (res.destroyed) return;
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(value));
        };
        if (!sameSecret(req.headers.authorization, key)) return json(401, { error: 'Unauthorized.' });
        if (signal.aborted) return json(410, { error: 'Task ended.' });
        if (req.method === 'POST' && req.url === '/ready') {
            const state = await readJson(req).catch(() => null);
            const names = new Set(state?.tools || []);
            if (!tools?.every(tool => names.has(tool.function.name))) return json(400, { error: 'Incomplete tool registry.' });
            announceReady();
            return json(200, { ok: true });
        }
        if (req.method === 'GET' && req.url === '/tools') return json(200, tools || []);
        if (req.method === 'POST' && req.url === '/tool' && callTool) {
            try { return json(200, await callTool(await readJson(req))); }
            catch (error) { return json(200, { error: error.message }); }
        }
        if (req.method === 'GET' && req.url === '/outfits') {
            try { return json(200, await outfits()); }
            catch (error) { return json(400, { error: error.message }); }
        }
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
            return json(404, { error: 'Unknown prototype operation.' });
        // Mark receipt before reading the body. A lost response must never cause
        // the engine to replay a request that might already reach the provider.
        onModelAttempt();
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal.addEventListener('abort', abort, { once: true });
        res.once('close', abort);
        try {
            const body = await readJson(req);
            if (!Array.isArray(body.messages) || body.model !== 'companion-model')
                throw new Error('Invalid Harness model request.');
            if (Array.isArray(body.tools)) body.tools = consoleTools(body.tools);
            const maxRequests = config.automation?.maxModelRequests || 24;
            if (++requests > maxRequests) throw new Error('Automation reached its model-request limit.');
            const tuning = chatTuning(config);
            const maxTokens = tuning.max_tokens;
            if (maxTokens !== undefined && tuning.reasoning?.max_tokens >= maxTokens)
                throw new Error('Thinking budget exceeds the output space available in the model context window.');
            onRequest(requests);
            const prepared = prepareRequest ? await prepareRequest(body) : body;
            const { companionProtectedStart, companionRetainContext, companionWorkingContext, ...request } = prepared;
            // The SDK carrier has its own small budget. Never forward that as
            // a hidden cap on the real model: blank means provider default.
            const outgoing = { ...request, model: config.MODEL_NAME };
            for(const name of ['max_tokens','max_completion_tokens','reasoning','reasoning_effort','thinking','temperature','top_p'])delete outgoing[name];
            Object.assign(outgoing,tuning);
            if (maxTokens === undefined) delete outgoing.max_tokens;else outgoing.max_tokens=maxTokens;
            const fitted = fitContext(outgoing, contextWindow, companionProtectedStart ?? 1, companionRetainContext ? { workingContext: companionWorkingContext } : undefined);
            if (fitted.removed) onContext(fitted.removed);
            const upstream = await axios.post(config.AI_API_URL, fitted.body, {
                headers: { 'Content-Type': 'application/json',
                    ...(config.API_KEY ? { Authorization: 'Bearer ' + config.API_KEY } : {}) },
                responseType: 'stream', signal: controller.signal, timeout: 0,
                httpsAgent: getHttpsAgent(config.CA_CERT_PATH), proxy: false,
            });
            res.writeHead(200, { 'Content-Type': upstream.headers['content-type'] || 'text/event-stream',
                'Cache-Control': 'no-store' });
            upstream.data.on('error', () => res.destroy());
            let streamError;
            const observer = modelStream({ delta: onDelta, complete: onAssistant, requireExpression: config.publicAnswerProtocol === 1, secret: config.API_KEY });
            upstream.data.on('data', chunk => {
                try { observer.feed(chunk); }
                catch (error) { streamError = error;if (error.code === 'INCOMPLETE_PUBLIC_ANSWER') onAnswerFailure(error);upstream.data.destroy(error); }
            });
            upstream.data.once('end', () => {
                try { observer.finish(); }
                catch (error) { streamError = error;if (error.code === 'INCOMPLETE_PUBLIC_ANSWER') onAnswerFailure(error);res.destroy(error); }
            });
            upstream.data.pipe(res);
            await new Promise(resolve => { res.once('finish', resolve); res.once('close', resolve); });
            if (streamError) throw streamError;
        } catch (error) {
            // Axios errors may contain credentials/config: never send or log them.
            const detail = error.response ? await providerError(error, config.API_KEY)
                : error.code === 'ERR_CANCELED' ? 'Task cancelled.'
                : error.message.startsWith('Automation') || error.message.startsWith('Thinking') ||
                    error.message.startsWith('Unexpected internal automation')
                    ? error.message : 'Harness could not complete the model request.';
            if (!res.headersSent) json(502, { error: { message: detail, type: 'prototype_error' } });
            else res.destroy();
        } finally {
            signal.removeEventListener('abort', abort);
            res.off('close', abort);
        }
    });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    server.requestTimeout = 0;
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        ready: () => ready,
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise(resolve => server.close(resolve));
        },
    };
}

module.exports = { createGateway, sameSecret };
