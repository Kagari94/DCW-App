const express = require('express');
function makeRouter({ service } = {}) {
    const router = express.Router();
    const use = fn => async (req, res) => { try { const manager = (service || req.app.locals.localVoice)?.maintenance;if (!manager) throw Object.assign(Error('Restart the backend to activate voice repair.'), { status: 503 });await fn(manager, req, res); }
        catch (error) { res.status(error.status || 503).json({ error: error.message }); } };
    router.get('/voice/service/maintenance', use(async (manager, _req, res) => res.json(await manager.reload())));
    router.get('/voice/service/maintenance/log', use((manager, _req, res) => res.json({ text: manager.log() })));
    router.post('/voice/service/maintenance', use((manager, req, res) => res.status(202).json(manager.start(req.body))));
    router.post('/voice/service/maintenance/cancel', use((manager, req, res) => res.json(manager.cancel(req.body.id))));
    return router;
}
module.exports = { makeRouter };
