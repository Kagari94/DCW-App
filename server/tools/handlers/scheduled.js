const tool = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } });
const definition = { type: 'object', additionalProperties: false, properties: {
    name: { type: 'string' }, purpose: { type: 'string', description: 'Standalone purpose and ALL matching conditions. Ask the user for missing sources, interval or criteria.' },
    sources: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'object', properties: {
        url: { type: 'string' }, pathPrefix: { type: 'string', description: 'Approved URL path, exact by default; a trailing / permits descendants. This scope is visible for review.' } }, required: ['url'], additionalProperties: false } },
    schedule: { type: 'object', properties: { kind: { type: 'string', enum: ['interval', 'daily'] }, minutes: { type: 'integer', minimum: 5 },
        time: { type: 'string', description: 'Daily HH:MM' }, timezone: { type: 'string', description: 'Explicit IANA timezone for daily time.' } }, required: ['kind'], additionalProperties: false },
    notify: { type: 'object', properties: { mode: { type: 'string', enum: ['new', 'new_or_changed'] }, initial: { type: 'boolean' } }, additionalProperties: false }
}, required: ['name', 'purpose', 'sources', 'schedule'] };
const id = { id: { type: 'string' } };
const definitions = [
    tool('propose_scheduled_check', 'Prepare a requested recurring read-only public website check. It remains a draft until the user enables its review card, unless they previously opted into automatic enabling. No shell/login/purchase tools. Never promise checks while the backend/PC is off.', { definition }, ['definition']),
    tool('list_scheduled_checks', 'List saved recurring checks, their approved scope, next/last run and deferred/error reasons. These are different from Raspberry Pi audio alarms.'),
    tool('get_scheduled_check', 'Read a scheduled check and its recent verified results/evidence.', id, ['id']),
    tool('edit_scheduled_check', 'Propose a revised check. This pauses the old version and requires new approval unless automatic enabling was explicitly granted. Cannot change permissions or budgets.', { ...id, revision: { type: 'integer' }, definition }, ['id', 'revision', 'definition']),
    tool('pause_scheduled_check', 'Pause a requested scheduled check immediately. Use the task review card to resume; this does not delete its saved evidence.', id, ['id'])
];
function createScheduledTools(getService = require('../../lib/scheduled/service').getTaskService) {
    const proposed = task => ({ task, review: { type: 'scheduled_check', taskId: task.id, revision: task.revision },
        ui: { type: 'scheduled_check', taskId: task.id, revision: task.revision },
        note: task.enabled ? 'Enabled under the user\'s automatic-enable permission. Visible in Agent & automation > Scheduled checks.' : 'Draft saved. The user must review and Enable this exact revision in the task card. Do not claim it is running.' });
    return { definitions, source: 'Scheduled checks', handlers: {
        propose_scheduled_check: ({ definition }, config = {}) => proposed(getService().propose(definition, config, { agent: true })),
        list_scheduled_checks: () => getService().snapshot(),
        get_scheduled_check: ({ id }) => getService().detail(id),
        edit_scheduled_check: ({ id, revision, definition }, config = {}) => proposed(getService().propose(definition, config, { id, revision, agent: true })),
        pause_scheduled_check: ({ id }) => ({ task: getService().pause(id) })
    } };
}
module.exports = { ...createScheduledTools(), createScheduledTools };
