const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { HarnessTransport } = require('./transport');
const { profile, childEnvironment } = require('./profile');
const { createGateway } = require('./gateway');
const { createRuntimeBridge } = require('./runtimeBridge');
const { nativeAppearance } = require('../nativeAppearance');
const { CHAT_PROMPT, resolveContextWindow } = require('./context');
const { taskErrorMessage } = require('./providerError');
const { shellOutcome } = require('../agent/reliability');
const { workspaceLocation, prepareWorkspace } = require('./workspace');

const VERSION = '0.2.1-rc.2';
const RUNTIME = path.resolve(__dirname, '../../harness-runtime');
const BIN = path.join(RUNTIME, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
const ACTIVE = new Set(['starting', 'running', 'approval', 'cancelling']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function bad(message, status = 400) { throw Object.assign(new Error(message), { status }); }

function safeDirectory(root) {
    const target = path.resolve(root);
    // Never grant a sandbox workspace through a junction or symlink ancestor.
    for (let current = target; ; current = path.dirname(current)) {
        if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink())
            throw new Error('Automation paths cannot contain symbolic links or junctions.');
        if (path.dirname(current) === current) break;
    }
    fs.mkdirSync(target, { recursive: true });
    return fs.realpathSync(target);
}

function createHarnessService({
    root = path.resolve(__dirname, '../../data/harness-prototype'),
    getSettings = require('../../settings').getSettings,
    outfits = require('../../tools/handlers/outfits').handlers.list_outfits,
    spawnRuntime = (env, workspace, patch) => spawn(process.execPath,
        [BIN, '--profile', 'acp', '--patch', patch], {
            cwd: workspace, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        }),
    runtimeAvailable = () => {
        try {
            const installed = JSON.parse(fs.readFileSync(path.join(RUNTIME,
                'node_modules/@deepseek-ai/dsh/package.json'), 'utf8'));
            return installed.version === VERSION && fs.existsSync(BIN);
        } catch { return false; }
    },
    gatewayFactory = createGateway,
    idleRuntimeMs,
} = {}) {
    let task = null;
    let transport = null;
    let poisoned = false;
    let warmRuntime, warmTimer, warmClosing;
    const pending = new Map();
    // Grants are confined to the console capability + conversation workspace and
    // ACP sandbox policy stays on. They cover this process; the automation setting
    // consoleCommands='allow' makes the same grant without a prompt, which is what
    // survives a restart and a new machine.
    const permissions = new Map();
    const warmDuration = () => idleRuntimeMs ?? (() => {
        const minutes = require('./settings').validate(getSettings().automation).keepWarmMinutes;
        return minutes < 0 ? -1 : minutes * 60000;
    })();
    const busy = () => task && (!task.settled || ACTIVE.has(task.status));
    const event = (kind, text) => {
        task.updatedAt = new Date().toISOString();
        task.events.push({ kind, text: String(text).slice(0, 12000), at: task.updatedAt });
        task.events = task.events.slice(-60);
        task.options?.onEvent?.({ type: 'harness_status', taskId: task.id, status: task.status,
            text: String(text).slice(0, 1000) });
    };

    function snapshot() {
        return { installed: runtimeAvailable(), version: VERSION, busy: !!busy(), engineWarm: !!warmRuntime,
            permissions: [...permissions.values()].map(({ key, ...value }) => value),
            workspace: task?.workspace || workspaceLocation(root).directory,
            configuration: require('./settings').validate(getSettings().automation),
            task: task ? { id: task.id, status: task.status, prompt: task.prompt,
                startedAt: task.startedAt, updatedAt: task.updatedAt, deadline: task.deadline,
                output: task.output, error: task.error, events: task.events,
                conversationId: task.conversationId || null,
                approvals: [...pending.values()].map(item => ({ id: item.id, command: item.command })) } : null };
    }

    async function closeRuntime(host) {
        try { if (host.transport) await host.transport.close(); }
        finally { await host.bridge.close(); }
    }

    async function takeRuntime(fingerprint) {
        if (warmClosing) await warmClosing;
        if (poisoned) throw new Error('The previous runtime could not shut down. Restart the backend before another task.');
        clearTimeout(warmTimer);
        const host = warmRuntime;
        warmRuntime = null;
        if (!host) return null;
        if (host.fingerprint === fingerprint && !host.transport.closed &&
            host.transport.child.exitCode === null && host.transport.child.signalCode === null) return host;
        try { await closeRuntime(host); }
        catch (error) { poisoned = true; throw error; }
        return null;
    }

    function keepRuntime(host) {
        warmRuntime = host;
        // Retain one chat engine for the configured idle duration after a reply.
        // Its session is closed and bridge detached; cancellation always shuts it down.
        const duration = warmDuration();
        if (duration < 0) return;
        warmTimer = setTimeout(() => {
            if (warmRuntime !== host) return;
            warmRuntime = null;
            warmClosing = closeRuntime(host).catch(() => { poisoned = true; })
                .finally(() => { warmClosing = null; });
        }, duration);
        warmTimer.unref?.();
    }

    function approval(params) {
        if (!task || task.cancelled || params.sessionId !== task.sessionId) return null;
        const call = task.calls.get(params.toolCall?.toolCallId);
        const command = call?.rawInput?.command;
        const details = JSON.stringify(call?.rawInput, null, 2);
        const allow = params.options?.find(option => option.kind === 'allow_once')?.optionId;
        const deny = params.options?.find(option => option.kind === 'reject_once')?.optionId;
        // A prompt must identify the exact, complete command. Unknown/stale calls fail closed.
        if (typeof command !== 'string' || !command || !details || details.length > 16000 || !allow) return deny || null;
        const key = crypto.createHash('sha256').update(JSON.stringify([task.workspace, call.kind || 'execute'])).digest('hex');
        if (permissions.has(key)) return allow;
        // A configured policy grants without a prompt, so one setting replaces a
        // click on every command and keeps working after a restart.
        if (require('./settings').validate(getSettings().automation).consoleCommands === 'allow') {
            permissions.set(key, { key, id: crypto.randomUUID(),
                command: 'Console commands in this workspace', workspace: task.workspace,
                conversationId: task.conversationId || null, source: 'setting' });
            event('approval', 'Console commands allowed by the automation setting for this workspace.');
            return allow;
        }
        const id = crypto.randomUUID();
        return new Promise(resolve => {
            const timer = setTimeout(() => settle(false), 120000);
            const settle = (allowed, scope = 'once') => {
                clearTimeout(timer);
                pending.delete(id);
                if (allowed && scope === 'session') permissions.set(key, { key, id: crypto.randomUUID(),
                    command: 'Console commands in this workspace', workspace: task.workspace,
                    conversationId: task.conversationId || null });
                if (!task.cancelled) task.status = pending.size ? 'approval' : 'running';
                event('approval', allowed ? (scope === 'session' ? 'Console commands allowed for this workspace session.' : 'Command approved once.') : 'Command rejected or approval expired.');
                emitApproval();
                resolve(allowed ? allow : deny || null);
            };
            pending.set(id, { id, command: details, settle });
            task.status = 'approval';
            event('approval', 'Waiting for command approval (expires in 2 minutes).');
            emitApproval();
        });
    }

    function emitApproval() {
        const first = pending.values().next().value;
        task.options?.onEvent?.({ type: 'harness_approval', taskId: task.id,
            approvalId: first?.id || '', command: first?.command || '' });
    }

    function update(params) {
        if (!task || params.sessionId !== task.sessionId || task.cancelled) return;
        const item = params.update;
        if (item?.sessionUpdate === 'agent_message_chunk' && item.content?.type === 'text') {
            task.output = (task.output + item.content.text).slice(-64000);
            task.updatedAt = new Date().toISOString();
        } else if (item?.sessionUpdate === 'tool_call') {
            task.calls.set(item.toolCallId, item);
            event('tool', item.title || item.toolCallId);
        } else if (item?.sessionUpdate === 'tool_call_update') {
            task.calls.set(item.toolCallId, { ...task.calls.get(item.toolCallId), ...item });
            const result = (item.content || []).map(block => block.content?.text || '').filter(Boolean).join('\n');
            event('tool', `${item.status || 'updated'}: ${result || item.title || 'Tool call'}`);
            if (['completed', 'failed'].includes(item.status) && task.calls.get(item.toolCallId)?.kind === 'execute') {
                const outcome = shellOutcome(result, item.status);
                if (outcome.diagnostic) event('console', outcome.error);
            }
            task.options?.onToolResult?.(item);
        }
    }

    async function execute(config, appearance, timeoutMs) {
        let gateway, host, retainRuntime = false, modelRequests = 0, modelAttempted = false;
        const controller = new AbortController();
        task.controller = controller;
        const options = task.options || {};
        const abort = () => cancel(task.id);
        options.signal?.addEventListener('abort', abort, { once: true });
        options.pauseRuntime = reason => { task.pause = reason; cancel(task.id); };
        if (options.signal?.aborted) cancel(task.id);
        const timer = setTimeout(() => {
            task.error = 'Automation task reached its time limit.';
            cancel(task.id);
        }, timeoutMs);
        try {
            const workspace = safeDirectory(task.workspace);
            const home = safeDirectory(path.join(root, 'home'));
            event('status', 'Checking model context capacity...');
            const contextWindow = await resolveContextWindow(config, controller.signal);
            task.contextWindow = contextWindow;
            if (task.cancelled) return;
            // A process may be reused only with identical workspace, tools and model
            // configuration. Every turn still gets a fresh session and gateway.
            const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ workspace,
                chat: !!options.chat, contextWindow, tools: options.definitions,
                endpoint: config.AI_API_URL, model: config.MODEL_NAME,
                credential: config.API_KEY, certificate: config.CA_CERT_PATH })).digest('hex');
            host = await takeRuntime(fingerprint);
            const reused = !!host;
            event('status', reused ? 'Reusing automation engine...' : 'Starting automation engine...');
            if (!host) {
                const key = crypto.randomBytes(32).toString('hex');
                host = { key, fingerprint, bridge: await createRuntimeBridge(key) };
            }
            const key = host.key;
            gateway = await gatewayFactory({ config, key, signal: controller.signal,
                contextWindow,
                onContext: count => event('context', `Using recent history; ${count} older messages remain saved.`),
                outfits: () => outfits({}, { ...config, nativeAppearance: appearance }),
                tools: options.definitions, callTool: options.callTool,
                prepareRequest: options.prepareRequest, onDelta: options.onDelta,
                onAssistant: options.onAssistant,
                onModelAttempt: () => { modelAttempted = true; },
                onRequest: count => {
                    modelRequests = count;
                    event('model', `Model request ${count} of ${config.automation?.maxModelRequests || 24}.`);
                    options.onEvent?.({ type: 'reply_start' });
                } });
            if (task.cancelled) return;
            host.bridge.attach(gateway.url);
            if (!reused) {
                const patch = path.join(root, 'profile.json');
                const schemas = path.join(root, 'tools.json');
                if (options.chat) fs.writeFileSync(schemas, JSON.stringify(options.definitions));
                fs.writeFileSync(patch, JSON.stringify(profile({ workspace, bridgeUrl: host.bridge.url, chat: !!options.chat, contextWindow }), null, 2));
                const child = spawnRuntime(childEnvironment({ home, bridgeUrl: host.bridge.url, bridgeKey: key,
                    chat: !!options.chat, schemas }), workspace, patch);
                host.transport = new HarnessTransport(child, { onUpdate: update, onPermission: approval });
                transport = host.transport;
                await transport.request('initialize', { protocolVersion: 1,
                    clientCapabilities: {}, clientInfo: { name: 'desktop-companion', version: '1' } }, 90000);
                event('status', 'Loading companion tools...');
            } else transport = host.transport;
            if (options.chat && !reused) {
                let readinessTimer;
                try {
                    await Promise.race([gateway.ready(), new Promise((_, reject) => {
                        readinessTimer = setTimeout(() => reject(new Error('Companion tools did not initialize. ' + transport.tail.slice(-2500))), 10000);
                    })]);
                } finally { clearTimeout(readinessTimer); }
            }
            if (task.cancelled) return;
            const session = await transport.request('session/new', { cwd: workspace, mcpServers: [] }, 60000);
            task.sessionId = session.sessionId;
            if (task.cancelled) return;
            task.status = 'running';
            event('status', 'Harness ready. Running task.');
            let result;
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    result = await transport.request('session/prompt', { sessionId: task.sessionId,
                        prompt: [{ type: 'text', text: task.prompt }] }, timeoutMs);
                    break;
                } catch (error) {
                    // Retry only a failed LOCAL connection before the gateway saw any
                    // model request. A paid request or tool action must never be replayed.
                    if (task.cancelled || modelAttempted || modelRequests || task.calls.size || task.output ||
                        !/turn failed: Connection error\.?$/.test(error.message)) throw error;
                    if (attempt) throw new Error('The automation engine could not connect to the local companion bridge. Please try again.');
                    event('status', 'Reconnecting the local automation engine...');
                    await transport.request('session/close', { sessionId: task.sessionId }, 10000);
                    const retry = await transport.request('session/new', { cwd: workspace, mcpServers: [] }, 60000);
                    task.sessionId = retry.sessionId;
                }
            }
            if (!task.cancelled) {
                task.status = result.stopReason === 'end_turn' ? 'done' : 'error';
                if (task.status === 'error') task.error = `Harness stopped: ${result.stopReason || 'unknown reason'}.`;
                if (!task.output && task.status === 'done') task.output = 'Task finished without a text response.';
                event('status', task.status === 'done' ? 'Task complete.' : task.error);
            }
            await transport.request('session/close', { sessionId: task.sessionId }, 10000);
            retainRuntime = !!options.chat && task.status === 'done' && !task.cancelled && warmDuration() !== 0 &&
                require('./settings').validate(getSettings().automation).enabled;
        } catch (error) {
            if (!task.cancelled) {
                task.status = 'error';
                task.error = taskErrorMessage(error);
                event('error', task.error);
            }
        } finally {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', abort);
            for (const item of [...pending.values()]) item.settle(false);
            controller.abort();
            host?.bridge.detach();
            if (gateway) await gateway.close();
            await options.beforeSettle?.();
            if (host) {
                if (retainRuntime && !task.cancelled) keepRuntime(host);
                else try { await closeRuntime(host); }
                catch (error) { poisoned = true; task.error = error.message; }
            }
            transport = null;
            if (task.cancelled) task.status = task.error ? 'error' : 'cancelled';
            task.settled = true;
            task.updatedAt = new Date().toISOString();
        }
    }

    function start(body, options = {}) {
        if (poisoned) bad('The previous runtime could not shut down. Restart the backend before another task.', 409);
        if (busy() || (task && !task.settled)) bad('An automation task is still running or shutting down.', 409);
        if (!runtimeAvailable()) bad('Install the optional pinned Harness runtime first.', 503);
        if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 12000)
            bad('Enter a task of 1–12000 characters.');
        const minutes = body.timeoutMinutes ?? 10;
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) bad('Choose a time limit of 1–60 minutes.');
        const config = options.config || getSettings();
        if (!config.AI_API_URL || !config.MODEL_NAME) bad('Configure an AI provider and model first.');
        const appearance = nativeAppearance(body.nativeAppearance);
        const now = new Date();
        task = { id: crypto.randomUUID(), prompt: body.prompt.trim(), status: 'starting',
            startedAt: now.toISOString(), updatedAt: now.toISOString(),
            deadline: new Date(now.getTime() + minutes * 60000).toISOString(),
            output: '', error: '', events: [], calls: new Map(), cancelled: false, settled: false,
            workspace: options.workspace || prepareWorkspace(root, undefined, safeDirectory),
            conversationId: options.config?.conversationId, options };
        event('status', 'Starting automation...');
        task.completion = execute(config, appearance, minutes * 60000);
        return snapshot();
    }

    async function runChat(options) {
        const settings = require('./settings').validate(options.config.automation);
        options.chat = true;
        options.workspace = prepareWorkspace(root, options.config.conversationId, safeDirectory);
        start({ prompt: CHAT_PROMPT, timeoutMinutes: settings.timeoutMinutes,
            nativeAppearance: options.config.nativeAppearance }, options);
        await task.completion;
        if (task.pause) return task.pause;
        if (task.cancelled) throw Object.assign(new Error(task.error || 'Task stopped.'), { name: 'AbortError' });
        if (task.error) throw new Error(task.error);
        return { done: true };
    }

    function matching(id) {
        if (!UUID.test(id || '') || !task || task.id !== id) bad('Automation task not found.', 404);
    }

    function cancel(id) {
        matching(id);
        if (!task.settled && !task.cancelled) {
            task.cancelled = true;
            task.status = 'cancelling';
            event('status', 'Stopping task and its owned runtime.');
            for (const item of [...pending.values()]) item.settle(false);
            if (task.sessionId) transport?.notify('session/cancel', { sessionId: task.sessionId });
            task.controller?.abort();
            // Also unblock startup/permission waits; ACP cancellation alone cannot stop a stalled handshake.
            if (transport) void transport.close().catch(() => {});
        }
        return snapshot();
    }

    function decide(id, approvalId, allowed, scope = 'once') {
        matching(id);
        const item = pending.get(approvalId);
        if (!item || task.cancelled || !UUID.test(approvalId || '')) bad('Approval expired or no longer exists.', 409);
        if (typeof allowed !== 'boolean') bad('An explicit allow or reject decision is required.');
        if (!['once', 'session'].includes(scope) || (!allowed && scope !== 'once')) bad('Invalid approval scope.');
        item.settle(allowed, scope);
        return snapshot();
    }

    function revokePermission(id) {
        if (id !== 'all' && !UUID.test(id || '')) bad('Invalid permission ID.');
        if (id === 'all') permissions.clear();
        else for (const [key, value] of permissions) if (value.id === id) permissions.delete(key);
        return snapshot();
    }

    function configurationChanged() {
        clearTimeout(warmTimer);
        const host = warmRuntime;
        if (host && require('./settings').validate(getSettings().automation).enabled && warmDuration() !== 0)
            keepRuntime(host);
        else if (host) {
            warmRuntime = null;
            warmClosing = closeRuntime(host).catch(() => { poisoned = true; }).finally(() => { warmClosing = null; });
        }
        return snapshot();
    }

    async function close() {
        if (busy()) cancel(task.id);
        if (task?.completion) await task.completion;
        clearTimeout(warmTimer);
        const host = warmRuntime;
        warmRuntime = null;
        if (host) await closeRuntime(host);
        if (warmClosing) await warmClosing;
    }

    return { snapshot, start, runChat, cancel, decide, close, revokePermission, configurationChanged };
}

let sharedService;
function getHarnessService() { return sharedService ||= createHarnessService(); }
module.exports = { createHarnessService, getHarnessService, safeDirectory, VERSION };
