const ownership = require('./serverOwnership');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function createLifecycle({ owner = ownership, deadlineMs = 15000, exit = code => process.exit(code) } = {}) {
    let server, shuttingDown, state = 'starting', failure = '', includeVoice = false;
    const responses = new Set(), cleanup = [];
    const snapshot = () => ({ ...owner.current(), state, error: failure });
    function middleware(req, res, next) {
        if (req.path.startsWith('/api/server/')) return next();
        if (state !== 'running' && req.path !== '/health') return res.status(503).json({ error: 'The companion server is ' + state + '.' });
        responses.add(res);res.once('close', () => responses.delete(res));next();
    }
    function stop(options = {}) {
        if (shuttingDown) return shuttingDown;
        includeVoice = options.includeVoice === true;failure = options.error || '';state = 'stopping';
        shuttingDown = (async () => {
            const deadline = setTimeout(async () => { failure = 'Graceful shutdown timed out; use Force stop for remaining helpers.';
                await Promise.race([owner.update('failed', failure).catch(() => {}), delay(500)]);exit(1); }, deadlineMs);
            try {
                await owner.update('stopping');
                // Closing live response streams triggers each request's existing
                // cancellation path before databases and transports are closed.
                for (const response of responses) response.destroy();
                server?.close();server?.closeIdleConnections?.();
                const records = await owner.collect();
                const results = await Promise.allSettled(cleanup.map(fn => fn({ includeVoice })));
                await owner.processes('Stop', { records });
                const errors = results.filter(row => row.status === 'rejected').map(row => row.reason.message);
                if (errors.length) throw Error(errors.join('; '));
                if (failure) throw Error(failure);
                state = 'stopped';await owner.update('stopped');exit(0);
            } catch (error) { failure = error.message;await owner.update('failed', failure).catch(() => {});exit(1); }
            finally { clearTimeout(deadline); }
        })();return shuttingDown;
    }
    function install(app) {
        app.use(middleware);
        const local = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        app.get('/api/server/control', (req, res) => local(req) ? res.json(snapshot()) : res.status(403).json({ error: 'Manage this server on its own PC.' }));
        app.post('/api/server/control/stop', (req, res) => {
            if (!local(req)) return res.status(403).json({ error: 'Local server controls only.' });
            if (!owner.current()?.id || req.headers['x-companion-user-action'] !== 'server-control' || req.body?.instanceId !== owner.current()?.id ||
                typeof req.body?.includeVoice !== 'boolean') return res.status(409).json({ error: 'Server identity changed or user action is missing. Refresh before stopping.' });
            res.once('finish', () => void stop({ includeVoice: req.body.includeVoice }));
            res.status(202).json({ instanceId: owner.current().id, state: 'stopping' });
        });
    }
    return { snapshot, install, stop, add: fn => cleanup.push(fn),
        listen: async (http, ready = true) => { server = http;state = ready ? 'running' : 'starting';await owner.update(state); },
        ready: async () => { if (state !== 'stopping' && state !== 'stopped') { state = 'running';await owner.update(state); } },
        stopping: () => state === 'stopping' || state === 'stopped' };
}
module.exports = { createLifecycle, delay };
