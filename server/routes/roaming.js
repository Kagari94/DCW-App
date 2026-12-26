// ============================================
// server/routes/roaming.js — POST /api/roaming/decide (behind requireAuth)
// ============================================
const express = require('express');

const STATUS = { off: 409, busy: 409, rate: 429, invalid: 502, unavailable: 503, timeout: 504 };

function makeRouter({ decider = require('../lib/roaming/behaviour').createRoamingDecider() } = {}) {
    const router = express.Router();
    router.post('/roaming/decide', async (req, res) => {
        try {
            res.json(await decider.decide(req.body?.summary));
        } catch (error) {
            const status = error.status === 400 ? 400 : STATUS[error.code] || 500;
            res.status(status).json({ error: error.message, reason: error.code || 'error', fallback: status !== 400 });
        }
    });
    return router;
}

module.exports = { makeRouter };
