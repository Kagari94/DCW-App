// ============================================
// server/index.js — Express backend entrypoint
// ============================================
require('./lib/diagnostic-logs.cjs').captureBackend();
const path = require('path');
const express = require('express');
const { initializeMemoryDatabase } = require('./lib/memory/db.js');
const cors = require('cors');
const { initTools, getToolHandlers } = require('./tools');
const { startHeartbeats } = require('./lib/heartbeat/scheduler.js');
const ankiDueCardsCheck = require('./lib/heartbeat/checks/ankiDueCards.js');
const stockMonitorCheck = require('./lib/heartbeat/checks/stockMonitor.js');
const scheduledTasksCheck = require('./lib/heartbeat/checks/scheduledTasks.js');
const { getSettings } = require('./settings');
const stocks = require('./lib/stocks/service').getStockService();
const localVoice = require('./lib/localVoiceService').createLocalVoiceService({ getSettings });
const { router: eventsRouter, broadcast } = require('./routes/events.js');
const { makeRouter: makeAnkiRouter } = require('./routes/anki.js');
const { makeRouter: makeVisionRouter } = require('./routes/vision.js');

// Every registered heartbeat check — add a new one here (and its module
// under lib/heartbeat/checks/) to wire in another periodic reminder.
const heartbeatChecks = [ankiDueCardsCheck, stockMonitorCheck, scheduledTasksCheck];

const app = express();
const ownership = require('./lib/serverOwnership');
const { createLifecycle, delay } = require('./lib/serverLifecycle');
const lifecycle = createLifecycle();
app.locals.localVoice = localVoice;
const PORT = process.env.PORT || 3000;
// Loopback by default: remote devices reach the backend through the HTTPS
// reverse proxy on 3443 (running on this PC). Set HOST=0.0.0.0 only when a
// proxy or client on another machine must connect to port 3000 directly.
const HOST = process.env.HOST || '127.0.0.1';

app.use(cors());
app.use(express.json());

const { requireAuth } = require('./auth');
app.use('/api', requireAuth);
lifecycle.install(app);

app.get('/health', (req, res) => {
    res.json({ status: lifecycle.snapshot().state === 'running' ? 'ok' : lifecycle.snapshot().state,
        service: 'desktop-companion', serverControlVersion: 1, voice: localVoice.status() });
});
const chatRoutes = require('./routes/chat').makeRouter();
app.use('/api', chatRoutes);
app.use('/api', require('./routes/memory.js'));

app.use('/api', require('./routes/tools.js'));
app.use('/api', require('./routes/instructions.js'));
app.use('/api', require('./routes/harness.js').makeRouter());

app.use('/api', require('./routes/attachments'));

app.use('/api', require('./routes/documents'));

app.use('/api', eventsRouter);
app.use('/api', require('./routes/stocks').makeRouter({ service: stocks }));
app.use('/api', require('./routes/scheduled').makeRouter());
app.use('/api', require('./routes/installations').makeRouter());
app.use('/api', require('./routes/roaming').makeRouter());

// Voice files are only fetched by Pocket TTS on this PC (routes/voice.js
// rewrites the saved URL to loopback). They sit outside /api auth, so refuse
// anything that is not a direct local request — a request relayed by the
// reverse proxy arrives from loopback too, but carries forwarding headers.
const directLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
app.use('/voices', (req, res, next) => directLocal(req) ? next() : res.status(404).end(),
    express.static(path.join(__dirname, 'data/voices')));
const voiceRoutes = require('./routes/voice');
app.use('/api', voiceRoutes);
app.use('/api', require('./routes/voiceMaintenance').makeRouter());
app.get('/api/voice/service', (req, res) => res.json(localVoice.status()));
app.post('/api/voice/service/start', async (req, res) => { const state = await localVoice.ensure(); res.status(state.status === 'error' ? 503 : 200).json(state); });

const settingsRoutes = require('./routes/settings');
app.use('/api', settingsRoutes);

(async () => {
    // Bind before creating ownership records or workers. Another server cannot
    // overwrite a healthy instance's journal, and Stop works during MCP startup.
    const http = await new Promise((resolve, reject) => {
        const listener = app.listen(PORT, HOST, () => resolve(listener));listener.once('error', reject);
    });
    await ownership.initialize(PORT);
    await lifecycle.listen(http, false);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void lifecycle.stop());
    lifecycle.add(async options => {
        require('./lib/heartbeat/scheduler').stopHeartbeats();stocks.stop();
        require('./lib/scheduled/service').getTaskService().close();
        require('./lib/installations').getInstallService().close();
        await require('./lib/harness/folderPreparation').getFolderPreparationService().close();
        require('./lib/memory').stopMemoryWorker();
        const foreground = require('./lib/memory/foreground');foreground.cancelBackground();
        const results = await Promise.allSettled([
            require('./tools/mcpClients').closeMcpTools(),
            require('./lib/harness/service').getHarnessService().close(),
            localVoice.close(options),
        ]);
        const until = Date.now() + 4000;
        while ((foreground.isForegroundBusy() || foreground.isBackgroundBusy()) && Date.now() < until) await delay(50);
        if (foreground.isForegroundBusy() || foreground.isBackgroundBusy()) throw Error('Requests did not settle before shutdown.');
        require('./lib/memory/db').closeMemoryDatabase();
        const failed = results.find(row => row.status === 'rejected');if (failed) throw failed.reason;
    });
    await initializeMemoryDatabase();
    if (lifecycle.stopping()) return;
    require('./lib/memory').startMemoryWorker();
    await initTools();
    if (lifecycle.stopping()) return;
    startHeartbeats(heartbeatChecks, { getToolHandlers, broadcast, getSettings, stocks });
    stocks.start();

    // Both factories need `broadcast` (vision) / `getToolHandlers` (anki),
    // neither of which is meaningfully ready before this point — built
    // here rather than required as ready-made routers.
    app.use('/api', makeAnkiRouter({ getToolHandlers }));
    app.use('/api', makeVisionRouter({ broadcast }));

    await lifecycle.ready();
    if (lifecycle.stopping()) return;
    // Auth/provider secrets have been registered before adopting old tails.
    getSettings();require('./lib/diagnostic-logs.cjs').getLogs().adoptRecent('Backend', path.join(__dirname, 'data'));
    localVoice.ensure().then(state => console.log('Local voice:', state.message));
    console.log(`Server running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}${HOST === '0.0.0.0' ? ' (all interfaces)' : ''}`);
})().catch(error => { console.error('Server startup failed:', error.message);void lifecycle.stop({ error: error.message }); });
