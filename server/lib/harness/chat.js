const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { validateConversationId } = require('../../conversations');
const { pendingToolCalls } = require('../toolLoop');
const { buildExpandedMessages } = require('../attachmentProcessor');
const { createWorkspaceTools } = require('./files');
const { safeDirectory, getHarnessService } = require('./service');
const { validators } = require('./schema');
const { mainRequestStart } = require('./context');
const { createReliability, shellOutcome, currentTurnStart } = require('../agent/reliability');
const consoleHost = require('./consoleEnvironment');
const { prepareWorkspace } = require('./workspace');
const folderTools = require('./folderTools');

function createChatRunner({ service = getHarnessService(),
    root = path.resolve(__dirname, '../../data/harness-prototype'),
    getDefinitions = require('../../tools').getToolDefinitions,
    getHandlers = require('../../tools').getToolHandlers,
    prepareMessages = (...args) => require('../toolCallLoop').prepareMessages(...args),
    generatedRoot,
} = {}) {
    return async function runHarnessChat(messages, config, onDelta) {
        validateConversationId(config.conversationId);
        if (config.signal?.aborted) throw Object.assign(new Error('Task stopped.'), { name: 'AbortError' });
        const workspace = prepareWorkspace(root, config.conversationId, safeDirectory);
        let additionalWritableRoots = [];
        let consoleState = null;
        let fullAccess = service.consoleAccess?.().mode === 'full';
        const files = createWorkspaceTools({ workspace, conversationId: config.conversationId, generatedRoot });
        const folderService = !fullAccess && config.folderPreparationProtocol === 1 && config.installationLocal === true ? require('./folderPreparation').getFolderPreparationService() : null;
        const baseDefinitions = [...new Map([...getDefinitions(config), ...files.definitions, consoleHost.definition, ...(folderService ? folderTools.definitions : [])]
            .map(definition => [definition.function.name, definition])).values()];
        const agent = createReliability(messages, baseDefinitions);
        const definitions = agent.catalog.definitions;
        const validateArgs = validators(definitions);
        const handlers = { ...getHandlers(), ...files.handlers, ...(folderService ? folderTools.handlers(folderService) : {}),
            get_console_environment: async args => ({ ...await consoleHost.diagnoseConsoleEnvironment(workspace, additionalWritableRoots, consoleState, args),
                ...(folderService ? { folderPreparations: folderService.snapshot(), preparationTool: 'propose_folder_preparation requires a separate direct native review; console approval is insufficient.' } : {}) }) };
        const uiEvents = [], calls = new Map(), operations = new Map(), results = new Set(), images = new Map(), inFlight = new Set();
        let emitted = false, answerFailure = null, repairing = false;
        const options = { config, definitions, signal: config.signal, onDelta: text => { emitted ||= !!text;onDelta?.(text); }, onEvent: config.onEvent,
            onSandboxPolicy: policy => {
                additionalWritableRoots = policy.additionalWritableRoots;
                consoleState = policy.consoleState || null;
                fullAccess = policy.consoleAccess === 'full';
            },
            onAnswerFailure: error => { answerFailure = error; } };
        options.beforeSettle = () => Promise.allSettled([...inFlight]);
        let finalMessage = null, paused = null;
        const callResult = (id, result) => {
            if (results.has(id)) return;
            results.add(id);
            messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(result) });
        };
        // Restore outstanding calls after the normal screen-capture continuation.
        for (const call of pendingToolCalls(messages)) calls.set(call.id, call);

        async function executeTool({ name, args, callId }) {
            const call = calls.get(callId);
            if (!call || call.function.name !== name || !isDeepStrictEqual(JSON.parse(call.function.arguments || '{}'), args))
                throw new Error('Tool call does not match the active model request.');
            if (operations.has(callId)) return operations.get(callId);
            const operation = (async () => {
                if (config.signal?.aborted) throw Object.assign(new Error('Task stopped.'), { name: 'AbortError' });
                let result;
                try {
                    validateArgs(name, args);
                    result = await agent.execute(name, args, handlers[name], config);
                } catch (error) { result = agent.observe(name, args, { error: error.message }); }
                if (result?.ui) uiEvents.push(result.ui);
                if (result?.__needScreenFrame) {
                    paused = { needsScreenFrame: { toolCallId: callId, ...(result.screenRequest ? { request: result.screenRequest } : {}) }, uiEvents };
                    options.pauseRuntime?.(paused);
                    return { pending_screen_capture: true };
                }
                if (result?.__viewImage) {
                    const image = result.__viewImage;
                    const injection = { role: 'user', content: `[Viewing image: ${image.filename}]`,
                        attachments: [{ path: image.absolutePath, filename: image.filename,
                            storedFilename: image.storedFilename, size: image.size }] };
                    result = { ok: true, note: `Image ${image.filename} loaded; see the following image.` };
                    callResult(callId, result);
                    messages.push(injection);
                    images.set(callId, injection);
                } else callResult(callId, result);
                return result;
            })();
            operations.set(callId, operation);
            inFlight.add(operation);
            try { return await operation; } finally { inFlight.delete(operation); }
        }

        // Old pending calls must settle before constructing the next model context.
        for (const call of [...calls.values()]) {
            await executeTool({ name: call.function.name, args: JSON.parse(call.function.arguments || '{}'), callId: call.id });
            if (paused) return paused;
        }
        let prefix = await prepareMessages(messages, config);
        const protectedStart=Math.min(config.activeRequestStart ?? Infinity,currentTurnStart(prefix));
        const steering=[];
        const anchor=item=>item.role==='tool'?'tool:'+item.tool_call_id:item.role==='assistant'&&item.tool_calls?.length?'assistant:'+item.tool_calls.map(call=>call.id).join(','):null;
        options.callTool = executeTool;
        options.prepareRequest = async body => {
            agent.assertProgress();
            // The app's canonical transcript supplies old history, identity, SOUL,
            // memory, reasoning replay and attachments. Harness supplies this run's
            // tool history and execution instructions. The synthetic carrier prompt
            // is not forwarded to the real model.
            const marker = mainRequestStart(body.messages);
            const runtimeInstructions = body.messages.slice(0, marker).filter(item => item.role === 'system')
                .map(item => typeof item.content === 'string' ? item.content : JSON.stringify(item.content)).join('\n');
            const runtimeSuffix=body.messages.slice(marker+1);
            const corrections=config.consumeQueuedMessages?.()||[];
            if(corrections.length)steering.push({after:anchor(runtimeSuffix.findLast(item=>anchor(item))||{}),messages:corrections.map(({queuedMessageId,...message})=>message)});
            const suffix = [];
            const inserted=new Set();
            const insert=tag=>{for(let i=0;i<steering.length;i++)if(!inserted.has(i)&&steering[i].after===tag){suffix.push(...steering[i].messages);inserted.add(i);}};
            insert(null);
            for (const item of runtimeSuffix) {
                // Use the parent's recorded evidence, including nonzero shell
                // exits which ACP can otherwise label as completed.
                const recorded = item.role === 'tool' && messages.findLast(message =>
                    message.role === 'tool' && message.tool_call_id === item.tool_call_id);
                suffix.push(recorded || item);
                if (item.role === 'tool' && images.has(item.tool_call_id)) {
                    suffix.push(...await buildExpandedMessages([images.get(item.tool_call_id)], config.conversationId));
                }
                if(anchor(item))insert(anchor(item));
            }
            // Parent-only steering is absent from ACP's carrier history. Reinsert
            // it at stable completed-tool anchors on every actual model request.
            // A changed runtime snapshot cannot shift it into a tool-call batch.
            for(let i=0;i<steering.length;i++)if(!inserted.has(i))suffix.push(...steering[i].messages);
            return { ...body, companionProtectedStart: protectedStart,
                companionRetainContext: true, companionWorkingContext: agent.workingContext(),
                tools: [...(body.tools || []).filter(tool => ['pwsh', 'bash'].includes(tool.function.name)), ...agent.catalog.visible()],
                messages: [{ ...prefix[0], content: prefix[0].content +
                '\n\nExecution instructions:\n' + runtimeInstructions + agent.instructions + (repairing ? require('../publicAnswer').repair : '') +
                '\nCurrent conversation workspace: ' + JSON.stringify(workspace) +
                '. Resolve paths on this PC. ' +
                (fullAccess ? 'Console Full access uses the backend Windows account. Change only files requested by the user. ' :
                    'Console writes are confined to this workspace' +
                    (additionalWritableRoots.length ? ' and these explicitly configured folders: ' + JSON.stringify(additionalWritableRoots) : '') + '. ') +
                (consoleState ? 'Current console provision status: ' + JSON.stringify(consoleState) + '. Only effectiveAdditionalWritableRoots are currently provisioned; recovering/blocked means no command ran. Do not retry an unavailable root unchanged. ' : '') +
                'On Windows invoke npm.cmd/npx.cmd rather than their PowerShell script shims; do not change the machine execution policy.' }, ...prefix.slice(1), ...suffix] };
        };
        options.onAssistant = message => {
            finalMessage = message;
            if (message.tool_calls?.length) {
                messages.push(message);
                for (const call of message.tool_calls) calls.set(call.id, call);
            }
        };
        options.onToolResult = update => {
            if (!['completed', 'failed'].includes(update.status) || results.has(update.toolCallId)) return;
            const call = calls.get(update.toolCallId);
            if (!call) return;
            const text = (update.content || []).map(block => block.content?.text || '').join('\n');
            const consoleCall = ['pwsh', 'bash'].includes(call.function.name);
            if (!consoleCall && update.status !== 'failed') return;
            const result = consoleCall ? shellOutcome(text, update.status) : { error: text || 'Tool execution failed.', isError: true };
            if (result.diagnostic) config.onEvent?.({ type: 'harness_status', text: result.error });
            let args;
            try { args = JSON.parse(call.function.arguments || '{}'); }
            catch { args = { invalid_arguments: call.function.arguments }; }
            agent.observe(call.function.name, args, result);
            callResult(update.toolCallId, result);
        };
        try {
            let result;
            try { result = await service.runChat(options);if (answerFailure) throw answerFailure; }
            catch (error) {
                if (!answerFailure || emitted || config.signal?.aborted) throw answerFailure || error;
                // One fresh generation may repair an invalid answer, but uses
                // the canonical completed tool history so actions are not replayed.
                await Promise.allSettled([...inFlight]);
                repairing = true;answerFailure = null;finalMessage = null;
                prefix = await prepareMessages(messages, config);
                steering.length=0;
                try { result = await service.runChat(options); } catch (error) { throw answerFailure || error; }
                if (answerFailure) throw answerFailure;
            }
            if (result.needsScreenFrame) return { ...result, uiEvents };
            if (!finalMessage?.content) throw new Error('The model ended without a reply.');
            return { message: finalMessage, uiEvents, generatedFiles: files.generatedFiles() };
        } finally {
            // Do not release the conversation lock while an already-started native
            // or MCP tool can still settle and change its recorded result.
            await Promise.allSettled([...inFlight]);
        }
    };
}

module.exports = { createChatRunner, runHarnessChat: (...args) => (defaultRunner ||= createChatRunner())(...args) };
let defaultRunner;
