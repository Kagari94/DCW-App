const { randomUUID } = require('node:crypto');
const { LIMITS, invalid, validateDefinition, nextDue } = require('./config');
const { createTaskStore } = require('./store');
const { readEvidence, fingerprint, modelMessages, validateEvaluation } = require('./evidence');
const { tryBeginBackground } = require('../memory/foreground');
const { chatTuning } = require('../openRouterTuning');

function createTaskService({ store = createTaskStore(), now = Date.now,
    getSettings = require('../../settings').getSettings,
    broadcast = require('../../routes/events').broadcast,
    fetchPage = readEvidence, callModel = require('../memory/llmClient').callLlm,
    beginBackground = tryBeginBackground,
    wake = () => require('../heartbeat/scheduler').refreshHeartbeat('scheduled-tasks') } = {}) {
    let flight = null, preview = null, closing = false, closed = false;
    const configuration = () => ({ paused: false, allowAutomatic: false, dailyRequests: LIMITS.dailyRequests, ...store.meta('config') });
    const get = id => { const task = store.get(id);if (!task) throw invalid('Scheduled check not found.', 404);return task; };
    const publicTask = task => {
        const { baseline, evidenceHash, savedPages, failures, ...result } = task;
        const timezone = task.definition.schedule.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
        const format = at => at ? new Intl.DateTimeFormat('en-GB', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(at) + ` (${timezone})` : '—';
        result.nextRunLabel = format(task.enabled ? Math.max(task.nextRunAt || 0, task.retryAt || 0) : 0);result.lastRunLabel = format(task.lastRunAt);
        if (configuration().paused && task.enabled) result.state = 'paused_globally';
        return result;
    };
    const changed = () => { broadcast({ type: 'scheduled_tasks_changed' });if (!flight) wake(); };
    function usage() {
        const day = new Date(now()).toISOString().slice(0, 10), saved = store.meta('usage');
        return saved?.day === day ? saved : { day, requests: 0, inputTokens: 0, outputTokens: 0 };
    }
    function snapshot() { return { tasks: store.list().map(publicTask), config: configuration(), usage: usage(), limits: LIMITS, storageBytes: store.retainedBytes(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }; }
    function detail(id) { return { task: publicTask(get(id)), runs: store.runs(id).map(run => ({ ...run, createdLabel: new Date(run.created).toISOString() })), config: configuration(), usage: usage(), limits: LIMITS }; }
    function requireRevision(task, revision) { if (task.revision !== revision) throw invalid('This task changed. Reload its review card before enabling or saving.', 409); }
    function cancel(id) { if (flight && (!id || flight.id === id)) flight.controller.abort(); }
    function enable(id, revision, automatic = false) {
        const task = get(id);requireRevision(task, revision);
        if (task.enabled && task.approvedRevision === revision) return publicTask(task);
        task.enabled = true;task.approvedRevision = revision;task.approval = automatic ? 'automatic_opt_in' : 'user';
        task.state = 'scheduled';task.reason = '';task.nextRunAt = now();task.retryAt = 0;task.manualRunAt = null;task.failures = 0;
        store.save(task);changed();return publicTask(task);
    }
    // Models can propose definitions, never submit an enabled/approved flag.
    // The sole exception is the user's separate, explicit automatic-enable grant.
    function propose(definition, origin = {}, { id, revision, agent = false } = {}) {
        const valid = validateDefinition(definition), previous = id ? get(id) : null;
        if (previous) requireRevision(previous, revision);
        else if (store.list().length >= LIMITS.tasks) throw invalid(`At most ${LIMITS.tasks} scheduled checks can be saved.`);
        if (previous) cancel(id);
        const task = { id: id || randomUUID(), revision: (previous?.revision || 0) + 1, definition: valid,
            enabled: false, approvedRevision: null, state: 'draft', reason: 'Review this revision, then Enable.',
            created: previous?.created || now(), originCharacter: previous?.originCharacter || String(origin.characterId || '').slice(0, 120),
            originName: previous?.originName || String(origin.character?.name || origin.characterId || 'User').slice(0, 200),
            originConversation: previous?.originConversation || String(origin.conversationId || '').slice(0, 120),
            nextRunAt: null, retryAt: 0, baseline: [], savedPages: [], failures: 0, lastRunAt: null, lastResult: null };
        store.transaction(() => { store.save(task);store.prune(now()); });
        broadcast({ type: 'scheduled_check_proposed', taskId: task.id, revision: task.revision, conversationId: task.originConversation });
        if (agent && configuration().allowAutomatic) return enable(task.id, task.revision, true);
        changed();return publicTask(task);
    }
    function pause(id) {
        const task = get(id);cancel(id);task.enabled = false;task.state = 'paused';task.reason = 'Paused by request.';task.nextRunAt = null;task.manualRunAt = null;
        store.save(task);changed();return publicTask(task);
    }
    function remove(id) { get(id);cancel(id);store.remove(id);changed(); }
    function configure(value) {
        const config = configuration();
        for (const key of ['paused', 'allowAutomatic']) if (key in value) {
            if (typeof value[key] !== 'boolean') throw invalid(`Invalid ${key}.`);
            config[key] = value[key];
        }
        if ('dailyRequests' in value) {
            if (!Number.isInteger(value.dailyRequests) || value.dailyRequests < 0 || value.dailyRequests > 10000) throw invalid('Daily model requests must be 0–10000.');
            config.dailyRequests = value.dailyRequests;
            if (config.dailyRequests > configuration().dailyRequests) for (const task of store.list()) {
                if (task.enabled && task.deferCode === 'DAILY_BUDGET') { task.retryAt = 0;task.deferCode = null;task.state = 'scheduled';task.reason = '';store.save(task); }
            }
        }
        store.setMeta('config', config);if (config.paused) cancel();changed();return snapshot();
    }
    function revoke() {
        cancel();
        store.transaction(() => {
            store.setMeta('config', { ...configuration(), allowAutomatic: false });
            for (const task of store.list()) {
                task.enabled = false;task.approvedRevision = null;task.state = 'paused';task.reason = 'Scheduled access revoked. Review and Enable to resume.';task.nextRunAt = null;store.save(task);
            }
        });changed();return snapshot();
    }
    function runNow(id) {
        const task = get(id);
        if (!task.enabled || task.approvedRevision !== task.revision) throw invalid('Enable this reviewed task before running it.', 409);
        if (flight?.id !== id) { task.manualRunAt = now();task.retryAt = 0;store.save(task);changed(); }
        return publicTask(get(id));
    }
    async function previewSource(id, signal) {
        const task = get(id);
        if (preview) throw invalid('A source preview is already running.', 409);
        const controller = new AbortController();preview = controller;
        try {
            const pages = [];
            const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(LIMITS.timeoutMs), ...(signal ? [signal] : [])]);
            for (const source of task.definition.sources) pages.push(await fetchPage(source.url, { sources: task.definition.sources, signal: combined }));
            return { taskId: id, pages, note: 'Source preview only. No model request or recurring activation.' };
        } finally { if (preview === controller) preview = null; }
    }
    function notice(task, run, title, body) {
        return { id: run.id, taskId: task.id, created: now(), title, body: body.slice(0, 2000), read: false };
    }
    // Restart recovers only enabled, approved work. Past intervals are collapsed
    // into a single catch-up; a half-written run never becomes a new baseline.
    for (const task of store.list()) if (task.state === 'running') {
        task.state = task.enabled ? 'deferred' : 'paused';task.reason = 'Previous check was interrupted by a restart.';task.retryAt = 0;store.save(task);
        const run = store.runs(task.id).find(row => row.outcome === 'running');
        if (run) store.saveRun({ ...run, outcome: 'interrupted', finished: now() });
    }
    async function tick({ signal } = {}) {
        if (closed || closing || flight || configuration().paused) return;
        let task = store.list().filter(t => t.enabled && t.approvedRevision === t.revision && (t.manualRunAt || t.nextRunAt <= now()) && (t.retryAt || 0) <= now())
            .sort((a, b) => (a.lastAttemptAt || 0) - (b.lastAttemptAt || 0))[0];
        if (!task) return;
        const lease = beginBackground();
        if (!lease) {
            task.state = 'deferred';task.reason = 'Waiting for active chat or other background work.';task.retryAt = now() + 15000;store.save(task);return;
        }
        const controller = new AbortController();flight = { id: task.id, controller };
        const owned = flight, combined = AbortSignal.any([controller.signal, lease.signal, AbortSignal.timeout(LIMITS.timeoutMs), ...(signal ? [signal] : [])]);
        const run = { id: randomUUID(), taskId: task.id, revision: task.revision, created: now(), outcome: 'running', requests: 0, inputTokens: 0, outputTokens: 0 };
        const current = () => { if (closing) return false;const saved = store.get(task.id);return saved?.enabled && saved.revision === task.revision && saved.approvedRevision === task.revision && !configuration().paused; };
        const guard = () => { combined.throwIfAborted();if (!current()) throw new DOMException('Task changed.', 'AbortError'); };
        let config;
        try {
            config = structuredClone(getSettings());
            task.lastAttemptAt = now();task.state = 'running';task.reason = '';store.save(task);store.saveRun(run);
            const pages = [];
            const urls = [...new Set([...task.definition.sources.map(source => source.url), ...(task.savedPages || []).map(page => page.url)])].slice(0, LIMITS.pages);
            for (const url of urls) { guard();pages.push(await fetchPage(url, { sources: task.definition.sources, signal: combined, previous: task.savedPages?.find(p => p.url === url) })); }
            if (pages.some(page => page.blocked)) throw Object.assign(new Error('The source requires login/JavaScript, is blocked, or has no readable content. Open Source preview.'), { permanent: true });
            let result;
            if (task.evidenceHash && fingerprint(pages) === task.evidenceHash) result = { coverage: task.lastResult?.coverage || 'complete', summary: 'Source evidence is unchanged; no model request needed.', items: null, followUrls: [] };
            else {
                const tuning = chatTuning(config), maxTokens = Math.min(tuning.max_tokens || 8192, 16384);
                if (tuning.reasoning?.max_tokens >= maxTokens) throw Object.assign(new Error('Selected thinking budget leaves no room for scheduled-check output. Lower it in Connections & AI.'), { permanent: true });
                const evaluate = async (smaller, jsonMode = true) => {
                    guard();
                    const content = await callModel(modelMessages(task, pages, smaller), config, {
                        signal: combined, timeout: LIMITS.timeoutMs, maxTokens, requestTuning: tuning,
                        recordMetrics: false, responseFormat: jsonMode ? { type: 'json_object' } : undefined,
                        beforeRequest: () => {
                            guard();const used = usage();
                            if (run.requests >= LIMITS.requests) throw Object.assign(new Error('This check reached its model-request limit.'), { code: 'RUN_BUDGET' });
                            if (used.requests >= configuration().dailyRequests) throw Object.assign(new Error('Daily scheduled-check model budget reached (resets at 00:00 UTC).'), { code: 'DAILY_BUDGET' });
                            run.requests++;used.requests++;store.setMeta('usage', used);
                        },
                        onUsage: value => {
                            const input = Math.max(0, Number(value.prompt_tokens) || 0), output = Math.max(0, Number(value.completion_tokens) || 0), used = usage();
                            run.inputTokens += input;run.outputTokens += output;used.inputTokens += input;used.outputTokens += output;store.setMeta('usage', used);
                        } });
                    return validateEvaluation(content, task, pages);
                };
                try { result = await evaluate(false); }
                catch (error) {
                    const unsupportedJson = error.response?.status === 400 && /response_format|json_object/.test(String(error.response?.data?.error?.message || ''));
                    if (unsupportedJson && run.requests < LIMITS.requests && !combined.aborted) result = await evaluate(true, false);
                    else {
                    if (combined.aborted || error.code === 'DAILY_BUDGET' || run.requests >= LIMITS.requests || error.response || error.code === 'RUN_BUDGET') throw error;
                    result = await evaluate(true);
                    }
                }
                if (result.followUrls.length && run.requests < LIMITS.requests && pages.length < LIMITS.pages) {
                    for (const url of result.followUrls.filter(url => !pages.some(page => page.url === url)).slice(0, LIMITS.pages - pages.length)) {
                        guard();pages.push(await fetchPage(url, { sources: task.definition.sources, signal: combined }));
                    }
                    result = await evaluate(false);
                }
            }
            guard();
            if (result.coverage === 'blocked') throw Object.assign(new Error(result.summary || 'The source could not be evaluated. Open Source preview.'), { permanent: true });
            const prior = new Map((task.baseline || []).map(item => [item.id, item]));
            const changes = (result.items || []).filter(item => !prior.has(item.id) || task.definition.notify.mode === 'new_or_changed' && prior.get(item.id).fingerprint !== item.fingerprint);
            const initial = !task.evidenceHash;
            if (result.items) {
                for (const item of result.items) prior.set(item.id, item);
                if (prior.size > LIMITS.items) throw Object.assign(new Error('Baseline exceeds 500 items. Narrow the search/source instead of forgetting old matches.'), { permanent: true });
                task.baseline = [...prior.values()];
            }
            run.outcome = result.items === null ? 'unchanged' : result.coverage === 'partial' ? 'partial' : changes.length ? 'changed' : result.items.length ? 'unchanged' : 'no_match';
            run.finished = now();run.summary = result.summary;run.coverage = result.coverage;
            run.changes = changes.slice(0, 20);run.matchCount = result.items?.length ?? task.baseline.length;
            run.sources = pages.map(page => ({ url: page.url, title: page.title, truncated: page.truncated, pagination: page.pagination }));
            run.evidence = pages.map(page => `${page.url}\n${page.text}`).join('\n\n').slice(0, LIMITS.evidence);
            run.model = run.requests ? config.MODEL_NAME : null;
            task.evidenceHash = fingerprint(pages);task.savedPages = pages;task.lastRunAt = now();task.lastResult = { ...run, evidence: undefined };
            task.nextRunAt = task.nextRunAt > now() ? task.nextRunAt : nextDue(task.definition.schedule, now(), task.nextRunAt);
            task.manualRunAt = null;task.retryAt = 0;task.failures = 0;task.state = 'scheduled';task.reason = '';task.deferCode = null;
            const alert = changes.length && (!initial || task.definition.notify.initial)
                ? notice(task, run, task.definition.name, `${changes.length} ${initial ? 'matching' : 'new or changed'} item(s). ${result.summary}`) : null;
            guard();
            store.transaction(() => { store.save(task);store.saveRun(run);if (alert) store.saveNotice(alert);store.prune(now()); });
            if (alert) broadcast({ type: 'scheduled_task_alert', alert });
        } catch (error) {
            if (!current()) return;
            // A failed commit (including a storage cap) must preserve the last
            // committed comparison state, not retry saving an oversized draft.
            task = store.get(task.id);
            const cancelled = controller.signal.aborted || lease.signal.aborted || signal?.aborted;
            const dailyBudget = error.code === 'DAILY_BUDGET';
            task.deferCode = dailyBudget ? 'DAILY_BUDGET' : null;
            task.state = 'deferred';task.reason = cancelled ? 'Waiting for active chat or resumed background work.' : dailyBudget ? error.message :
                (error.response?.data?.error?.message || error.message || 'Check failed.').toString().replaceAll(config?.API_KEY || '\0', '[redacted]').slice(0, 500);
            task.retryAt = dailyBudget ? Date.parse(new Date(now() + 86400000).toISOString().slice(0, 10) + 'T00:00:00Z') : now() + (cancelled ? 15000 : Math.min(3600000, 30000 * 2 ** (task.failures || 0)));
            if (!cancelled && !dailyBudget) task.failures = (task.failures || 0) + 1;
            const attention = !cancelled && !dailyBudget && (error.permanent || error.status === 507 || [401, 403, 404].includes(error.response?.status) || task.failures >= 3);
            const retryHeader = error.response?.headers?.['retry-after'];
            const retryMs = typeof retryHeader === 'string' && !/^\d+(?:\.\d+)?$/.test(retryHeader)
                ? Date.parse(retryHeader) - now() : Number(retryHeader) * 1000;
            if (Number.isFinite(retryMs) && retryMs > 0 && retryMs <= 365 * 86400000) task.retryAt = now() + retryMs;
            if (attention) { task.enabled = false;task.state = 'needs_attention';task.nextRunAt = null; }
            run.outcome = cancelled || dailyBudget ? 'deferred' : 'error';run.summary = task.reason;run.finished = now();run.model = run.requests ? config?.MODEL_NAME : null;
            const alert = attention ? notice(task, run, `${task.definition.name}: needs attention`, task.reason) : null;
            store.transaction(() => { store.save(task);store.saveRun(run);if (alert) store.saveNotice(alert);store.prune(now()); });
            if (alert) broadcast({ type: 'scheduled_task_alert', alert });
        } finally {
            lease.release();if (flight === owned) flight = null;
            if (closing) { closed = true;store.close(); }
            else { store.checkpoint();broadcast({ type: 'scheduled_tasks_changed' }); }
        }
    }
    return { snapshot, detail, propose, enable, pause, remove, configure, revoke, runNow, previewSource, tick,
        unread: () => store.unread(), acknowledge: ids => { if (!Array.isArray(ids) || ids.length > LIMITS.notifications || ids.some(id => typeof id !== 'string')) throw invalid('Invalid notification IDs.');store.acknowledge(ids); },
        close: () => { if (closed || closing) return;closing = true;cancel();preview?.abort();if (!flight) { closed = true;store.close(); } } };
}
let singleton;
function getTaskService() { return singleton ||= createTaskService(); }
module.exports = { createTaskService, getTaskService };
