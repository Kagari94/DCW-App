const express = require('express');

function makeRouter({ service = require('../lib/harness/service').getHarnessService(),
    updateSettings = require('../settings').updateSettings,
    folders } = {}) {
    const folderApi = () => folders || require('../lib/harness/folderPreparation').getFolderPreparationService();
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
    // Access is read from local native preferences. Refresh accepts no policy
    // arguments, so the web API cannot enable Full access on its own.
    router.post('/harness/access/refresh', handle(() => service.configurationChanged()));
    router.post('/harness/tasks', handle(req => service.start(req.body || {})));
    router.post('/harness/tasks/:id/cancel', handle(req => service.cancel(req.params.id)));
    router.post('/harness/tasks/:id/approval', handle(req =>
        service.decide(req.params.id, req.body?.approvalId, req.body?.allowed, req.body?.scope)));
    router.post('/harness/permissions/revoke', handle(req => service.revokePermission(req.body?.id)));
    const asyncHandle = fn => async (req, res) => { try { res.json(await fn(req)); } catch (error) { res.status(error.status || 503).json({ error: error.message }); } };
    router.get('/harness/folders', asyncHandle(() => folderApi().describe ? folderApi().describe() : folderApi().snapshot()));
    router.post('/harness/folders/check', asyncHandle(() => folderApi().describe(true)));
    router.post('/harness/folders/roots', asyncHandle(req => folderApi().saveRoots(req.body || {})));
    router.post('/harness/folders/roots/cancel', asyncHandle(() => folderApi().cancelRootEdit()));
    router.post('/harness/folders/roots/reconcile', asyncHandle(() => folderApi().reconcileRootEdit()));
    router.post('/harness/folders/propose', asyncHandle(req => folderApi().propose(req.body || {})));
    // A review ticket can stop an engine but cannot change an ACL. The native
    // helper still requires real user input; there is no HTTP approve endpoint.
    router.post('/harness/folders/:id/review', asyncHandle(req => {
        if (req.headers['x-companion-user-action'] !== 'folder-review') throw Object.assign(Error('Open this review from the native app.'), { status: 403 });
        return folderApi().review(req.params.id, req.body?.action);
    }));
    router.post('/harness/folders/:id/cancel', asyncHandle(req => folderApi().cancel(req.params.id)));
    router.post('/harness/folders/:id/reconcile', asyncHandle(req => folderApi().reconcile(req.params.id)));
    router.post('/harness/folders/revoke', asyncHandle(() => folderApi().revokeAll()));
    return router;
}

module.exports = { makeRouter };
