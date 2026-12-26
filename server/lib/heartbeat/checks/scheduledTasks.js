module.exports = { id: 'scheduled-tasks', intervalMs: 15000,
    async run({ signal }) { await require('../../scheduled/service').getTaskService().tick({ signal });return null; } };
