const express = require('express');

function makeRouter({ service = require('../lib/harness/service').getHarnessService(),
    updateSettings = require('../settings').updateSettings } = {}) {
    const router = express.Router();
    // Console access is a local desktop feature. Existing /api auth is also required.
    router.use('/harness', (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress))
            return res.status(403).json({ error: 'Automation is available on the local machine only.' });
        next();
    });
    const handle = action => (req, res) => {
        try { res.json(action(req)); }
        catch (error) { res.status(error.status || 500).json({ error: error.message }); }
    };
    router.get('/harness', handle(() => service.snapshot()));
    router.post('/harness/config', handle(req => {
        updateSettings({ automation: req.body });
        return service.configurationChanged();
    }));
    router.post('/harness/tasks', handle(req => service.start(req.body || {})));
    router.post('/harness/tasks/:id/cancel', handle(req => service.cancel(req.params.id)));
    router.post('/harness/tasks/:id/approval', handle(req =>
        service.decide(req.params.id, req.body?.approvalId, req.body?.allowed, req.body?.scope)));
    router.post('/harness/permissions/revoke', handle(req => service.revokePermission(req.body?.id)));
    return router;
}

module.exports = { makeRouter };
