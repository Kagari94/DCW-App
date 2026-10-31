const http = require('node:http');
const { sameSecret } = require('./gateway');

// A warm engine keeps one private address. Each turn attaches a new gateway,
// carrying that turn's settings, cancellation, tool validation and request budget.
// Idle engines cannot reach a provider or execute a tool through this address.
async function createRuntimeBridge(key) {
    let target;
    const sockets = new Set();
    const paths = new Set(['/ready', '/tools', '/tool', '/outfits', '/v1/chat/completions']);
    const server = http.createServer((req, res) => {
        // The engine can pause between readiness and its first model request.
        // Single-use loopback sockets avoid reusing a connection closed during that pause.
        res.shouldKeepAlive = false;
        const fail = (status, message) => {
            if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
            res.end(JSON.stringify({ error: { message, type: 'prototype_error' } }));
        };
        if (!sameSecret(req.headers.authorization, key)) return fail(401, 'Unauthorized.');
        if (!target || !paths.has(req.url)) return fail(410, 'No active companion turn.');
        const upstream = http.request({ hostname: target.hostname, port: target.port,
            method: req.method, path: req.url, headers: req.headers, agent: false }, response => {
            res.writeHead(response.statusCode, { ...response.headers, connection: 'close' });
            response.on('error', () => res.destroy());
            response.pipe(res);
        });
        upstream.on('error', () => {
            if (res.headersSent) res.destroy();
            else fail(502, 'The local automation connection was interrupted.');
        });
        res.on('close', () => upstream.destroy());
        req.on('error', () => upstream.destroy());
        req.pipe(upstream);
    });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    server.requestTimeout = 0;
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const detach = () => {
        target = undefined;
        for (const socket of sockets) socket.destroy();
    };
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        attach(url) {
            const parsed = new URL(url);
            if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/' ||
                parsed.username || parsed.password || parsed.search || parsed.hash)
                throw new Error('Automation requires a private loopback gateway.');
            detach();
            target = parsed;
        },
        detach,
        async close() {
            detach();
            await new Promise(resolve => server.close(resolve));
        },
    };
}

module.exports = { createRuntimeBridge };
