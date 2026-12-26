const express = require('express');
function makeRouter({ service = require('../lib/scheduled/service').getTaskService() } = {}) {
    const router = express.Router();
    const handle = fn => async (req, res) => {
        try { await fn(req, res); }
        catch (error) { res.status(error.status || 503).json({ error: error.status ? error.message : 'Scheduled checks are unavailable. Retry or open the task details.' }); }
    };
    router.get('/scheduled', handle((_req, res) => res.json(service.snapshot())));
    router.get('/scheduled/unread', handle((_req, res) => res.json({ alerts: service.unread() })));
    router.post('/scheduled/read', handle((req, res) => { service.acknowledge(req.body.ids);res.json({ read: true }); }));
    // Configuration/Enable live only in the authenticated user UI API. No agent
    // tool exposes this automatic-enable permission or an approval flag.
    router.patch('/scheduled/config', handle((req, res) => res.json(service.configure(req.body))));
    router.post('/scheduled/revoke', handle((_req, res) => res.json(service.revoke())));
    router.post('/scheduled', handle((req, res) => res.status(201).json({ task: service.propose(req.body.definition) })));
    router.get('/scheduled/:id', handle((req, res) => res.json(service.detail(req.params.id))));
    router.patch('/scheduled/:id', handle((req, res) => res.json({ task: service.propose(req.body.definition, {}, { id: req.params.id, revision: req.body.revision }) })));
    router.post('/scheduled/:id/enable', handle((req, res) => res.json({ task: service.enable(req.params.id, req.body.revision) })));
    router.post('/scheduled/:id/pause', handle((req, res) => res.json({ task: service.pause(req.params.id) })));
    router.post('/scheduled/:id/run', handle((req, res) => res.json({ task: service.runNow(req.params.id) })));
    router.post('/scheduled/:id/preview', handle(async (req, res) => {
        const controller = new AbortController();req.on('aborted', () => controller.abort());res.on('close', () => controller.abort());
        res.json(await service.previewSource(req.params.id, controller.signal));
    }));
    router.delete('/scheduled/:id', handle((req, res) => { service.remove(req.params.id);res.json({ deleted: true }); }));
    return router;
}
module.exports = { makeRouter };
