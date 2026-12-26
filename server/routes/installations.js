const express = require('express');
function makeRouter({ service = require('../lib/installations').getInstallService() } = {}) {
    const router = express.Router();
    router.use('/installations', (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return res.status(403).json({ error: 'Manage installations on this PC with its native app.' });
        next();
    });
    const handle = fn => async (req, res) => { try { res.json(await fn(req)); } catch (error) { res.status(error.status || 503).json({ error: error.message }); } };
    router.get('/installations', handle(() => service.snapshot()));
    router.post('/installations/read', handle(req => service.acknowledge(req.body.ids)));
    router.get('/installations/:id/log', handle(req => service.log(req.params.id)));
    router.get('/installations/:id', handle(req => service.detail(req.params.id)));
    router.post('/installations/:id/cancel', handle(req => service.cancel(req.params.id)));
    router.post('/installations/:id/reconcile', handle(req => service.reconcile(req.params.id)));
    router.post('/installations/revoke', handle(() => service.revoke()));
    // There is deliberately no HTTP approve/start endpoint. Only the helper's
    // direct user review can launch an installer, followed by normal Windows UAC.
    return router;
}
module.exports = { makeRouter };
