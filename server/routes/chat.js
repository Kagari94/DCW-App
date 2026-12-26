// ============================================
// server/routes/chat.js — LM Studio chat completions, per-conversation
// ============================================
const express = require('express');
const { resolveAttachment } = require('../lib/chatAttachments');
const { keepAlive } = require('../lib/streamKeepalive');
const { nativeAppearance } = require('../lib/nativeAppearance');
const { validateConversationId } = require('../conversations');
const { withConversationLock } = require('../lib/conversationLock');
const { pendingToolCalls } = require('../lib/toolLoop');
const { readSystemPrompt } = require('../lib/systemPrompt');
const { beginForeground } = require('../lib/memory/foreground');
const { assertValidModelOutput } = require('../lib/modelOutput');
const { completeScreenCall } = require('../lib/screenText');

function conversationMatchesCharacter(conversation, selected) {
    if (conversation.characterId) return conversation.characterId === selected;
    return !selected || selected.toLowerCase().endsWith('.vrm');
}

function executionEngine(req, config, pending) {
    const engine = req.body.executionEngine || pending?.executionEngine || 'classic';
    if (!['classic', 'harness'].includes(engine)) throw Object.assign(new Error('Unknown chat engine.'), { status: 400 });
    if (config.automation?.enabled === false) return 'classic';
    if (engine === 'harness' && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress))
        throw Object.assign(new Error('Automation console access is available on the local machine only.'), { status: 403 });
    return config.automation?.enabled === false ? 'classic' : engine;
}

function streamLifetime(res) {
    const controller = new AbortController();
    if (res.destroyed || res.writableEnded) controller.abort();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    return controller.signal;
}

function preserveInterrupted(conversation, start, stopped) {
    if (!stopped && !conversation.messages.slice(start).some(item => item.role === 'tool' || item.queuedMessageId)) return false;
    for (const call of pendingToolCalls(conversation.messages)) conversation.messages.push({
        role: 'tool', tool_call_id: call.id,
        content: JSON.stringify({ error: 'Task interrupted; this call did not report a final result. Check existing work before retrying.' }),
    });
    conversation.messages.push({ role: 'assistant', content: stopped ? 'Task stopped.' :
        'The task was interrupted. Completed tool results and workspace files have been preserved.', interrupted: true });
    delete conversation.pendingTurn;
    return true;
}

function makeRouter({
    store = require('../conversations'),
    getSettings = require('../settings').getSettings,
    runWithTools = require('../lib/toolCallLoop').runWithTools,
    memory = require('../lib/memory'),
    systemPrompt = readSystemPrompt,
    screenAttachmentsRoot,
} = {}) {
    const { listConversations, loadConversation, saveConversation, createConversation,
        deleteConversation, maybeSetTitle } = { ...require('../conversations'), ...store };
    const { buildMemoryContext, runBackgroundMemoryJobs, finalizeIfSwitchingAway } = memory;

    function serialized(handler) {
        return async (req, res) => {
            const id = validateConversationId(req.params.id ?? req.body?.conversationId);
            await withConversationLock(id, async () => {
                if (res.destroyed || res.writableEnded) return;
                const release = beginForeground();
                try { return await handler(req, res); }
                finally { release(); }
            });
        };
    }

    const router = express.Router();
    const queue=require('../lib/chatQueue').createChatQueue({directory:store.queueDirectory,saveConversation,loadConversation});
    const currentPrompt = () => typeof systemPrompt === 'function' ? systemPrompt() : systemPrompt;

    function queueConversation(req){
        const conversation=loadConversation(validateConversationId(req.params.id));
        if(!conversation)throw Object.assign(Error('Conversation not found.'),{status:404});
        if(!conversationMatchesCharacter(conversation,getSettings().currentCharacter||null))throw Object.assign(Error('This conversation belongs to another companion.'),{status:409});
        return conversation;
    }
    // Do not use the full-turn serialized wrapper here: an active model/tool
    // holds that lock while the user must still be able to queue/edit corrections.
    router.get('/conversations/:id/queue',(req,res)=>res.json(queue.snapshot(queueConversation(req))));
    router.post('/conversations/:id/queue',(req,res)=>{
        const conversation=queueConversation(req);
        const result=queue.accept(conversation,req.body,getSettings().MAX_REQUEST_LENGTH);
        if(req.body.mode==='interrupt'&&!queue.isActive(conversation.id)&&conversation.pendingTurn){
            preserveInterrupted(conversation,conversation.pendingTurn.messageStart||1,true);saveConversation(conversation);
        }
        res.status(201).json(result);
    });
    router.patch('/conversations/:id/queue/:messageId',(req,res)=>res.json(queue.edit(queueConversation(req),validateConversationId(req.params.messageId),req.body.revision,req.body.text,getSettings().MAX_REQUEST_LENGTH)));
    router.delete('/conversations/:id/queue/:messageId',(req,res)=>res.json(queue.remove(queueConversation(req),validateConversationId(req.params.messageId),Number(req.query.revision))));


    // Finalize the previous conversation when the user switches away.
    let lastActiveConversationId = null;

    router.get('/conversations', (req, res) => {
        const selected = getSettings().currentCharacter || null;
        res.json({ conversations: listConversations().filter(item => conversationMatchesCharacter(item, selected)) });
    });

    router.post('/conversations', (req, res) => {
        const selected = getSettings().currentCharacter || null;
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'characterId') && req.body.characterId !== selected) {
            return res.status(409).json({ error: 'Selected companion changed. Try again.' });
        }
        const conversation = createConversation(currentPrompt(), selected);
        res.json(conversation);
    });

    router.get('/conversations/:id', (req, res) => {
        const conversation = loadConversation(req.params.id);
        if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
        if (!conversationMatchesCharacter(conversation, getSettings().currentCharacter || null)) {
            return res.status(409).json({ error: 'This conversation belongs to another companion.' });
        }
        res.json(conversation);
    });

    router.delete('/conversations/:id', serialized((req, res) => {
        const conversation = loadConversation(req.params.id);
        if (conversation && !conversationMatchesCharacter(conversation, getSettings().currentCharacter || null)) {
            return res.status(409).json({ error: 'This conversation belongs to another companion.' });
        }
        queue.forget(req.params.id);deleteConversation(req.params.id);
        memory.deleteConversationMemory?.(req.params.id);
        res.json({ deleted: true });
    }));

    // Both entrypoints complete a reply or persist a pending screen capture.
    async function runTurnAndRespond({ conversation, toolConfig, sendEvent, CONFIG, messageCountBeforeThisTurn, userTextForMemoryJobs }) {
        toolConfig.onEvent = sendEvent;
        toolConfig.activeRequestStart=conversation.pendingTurn?.messageStart ?? messageCountBeforeThisTurn;
        toolConfig.consumeQueuedMessages=()=>queue.consume(conversation,sendEvent);
        const { message: finalMessage, uiEvents, needsScreenFrame, generatedFiles: runtimeFiles } = await runWithTools(
            conversation.messages,
            toolConfig,
            (delta) => sendEvent({ type: 'delta', content: delta }),
        );

        if (needsScreenFrame) {
            // Nothing final happened — just persist the pending tool_calls
            // message that's now on conversation.messages, and tell the
            // client to go capture a frame and continue. No 'done' event,
            // no background memory jobs — those only make sense once there's
            // an actual reply.
            conversation.pendingTurn = {
                memoryContext: toolConfig.memoryContext, memoryRevision: toolConfig.memoryRevision, userText: userTextForMemoryJobs,
                toolCallId: needsScreenFrame.toolCallId,
                screenRequest: needsScreenFrame.request || { operation: 'image' },
                uiEvents: [...(conversation.pendingTurn?.uiEvents || []), ...(uiEvents || [])],
                nativeAppearance: toolConfig.nativeAppearance,
                executionEngine: toolConfig.executionEngine,
                messageStart: conversation.pendingTurn?.messageStart ?? messageCountBeforeThisTurn,
            };
            saveConversation(conversation);
            sendEvent({ type: 'need_screen_frame', toolCallId: needsScreenFrame.toolCallId, conversationId: conversation.id,
                screenRequest: conversation.pendingTurn.screenRequest });
            return;
        }

        // Everything runWithTools appended this turn — tool calls, tool results,
        // and any injected image-view/screen-frame turns — now lives directly on
        // conversation.messages, since the loop mutates it in place. Scan just the
        // new slice for any generated-document markers, same as before.
        const toolTurns = conversation.messages.slice(conversation.pendingTurn?.messageStart ?? messageCountBeforeThisTurn);
        const generatedFiles = [...(runtimeFiles || [])];
        for (const turn of toolTurns) {
            if (turn.role !== 'tool') continue;
            try {
                const parsed = JSON.parse(turn.content);
                if (parsed?.generatedFile && !generatedFiles.some(file => file.storedFilename === parsed.generatedFile.storedFilename))
                    generatedFiles.push(parsed.generatedFile);
            } catch { /* not JSON or no generatedFile — ignore */ }
        }

        const reply = finalMessage.content;
        if (!reply) throw new Error('No content in AI response.');
        assertValidModelOutput(reply);

        conversation.messages.push({
            role: 'assistant',
            content: reply,
            // Final answers need the same reasoning replay data as tool calls.
            // Keep these provider fields separate from displayed/spoken content.
            ...(finalMessage.reasoning_details ? { reasoning_details: finalMessage.reasoning_details } : {}),
            ...(typeof finalMessage.reasoning_content === 'string' ? { reasoning_content: finalMessage.reasoning_content } : {}),
            ...(typeof finalMessage.reasoning === 'string' ? { reasoning: finalMessage.reasoning } : {}),
            ...(generatedFiles.length ? { generatedFiles } : {}),
        });
        const allUiEvents = [...(conversation.pendingTurn?.uiEvents || []), ...(uiEvents || [])];
        delete conversation.pendingTurn;
        maybeSetTitle(conversation);
        saveConversation(conversation);

        // A resumed turn retains the original user text for memory extraction.
        if (userTextForMemoryJobs) {
            runBackgroundMemoryJobs({
                conversation,
                userText: userTextForMemoryJobs,
                assistantText: reply,
                config: CONFIG,
            });
        }

        sendEvent({
            type: 'done',
            reply,
            conversationId: conversation.id,
            title: conversation.title,
            uiEvents: allUiEvents,
            generatedFiles,
        });
    }

    router.post('/chat', serialized(async (req, res) => {
        const CONFIG = getSettings();
        const { conversationId, screenSessionActive, queuedMessageId } = req.body;
        let { attachments } = req.body;
        let message=req.body.message;

        if (!queuedMessageId && (!message || typeof message !== 'string')) {
            return res.status(400).json({ error: 'Message is required.' });
        }
        if (!conversationId) {
            return res.status(400).json({ error: 'conversationId is required.' });
        }
        if (typeof message==='string' && message.length > CONFIG.MAX_REQUEST_LENGTH) {
            return res.status(400).json({ error: `Request too long. Max ${CONFIG.MAX_REQUEST_LENGTH} characters.` });
        }
        if (attachments !== undefined && !Array.isArray(attachments)) {
            return res.status(400).json({ error: 'attachments must be an array.' });
        }

        const conversation = loadConversation(conversationId);
        if (!conversation) {
            return res.status(404).json({ error: 'Conversation not found.' });
        }
        if (!conversationMatchesCharacter(conversation, CONFIG.currentCharacter || null)) {
            return res.status(409).json({ error: 'This conversation belongs to another companion.' });
        }

        if (conversation.pendingTurn) {
            return res.status(409).json({ error: 'Finish the pending screen capture before sending another message.' });
        }
        if (attachments?.length) {
            attachments = await Promise.all(attachments.map(item =>
                resolveAttachment(conversationId, item?.storedFilename, screenAttachmentsRoot)));
        }
        if(queuedMessageId){validateConversationId(queuedMessageId);message=queue.previewDispatch(conversation,queuedMessageId).text;}
        if(message.length>CONFIG.MAX_REQUEST_LENGTH)return res.status(400).json({error:'Queued text exceeds the current message length limit.'});
        const engine = executionEngine(req, CONFIG);
        const signal = streamLifetime(res);

        // If the previous request was for a different conversation, that one is
        // being left now — finalize its summary in the background so it becomes
        // searchable memory. Fire-and-forget: never blocks this request.
        if (lastActiveConversationId && lastActiveConversationId !== conversationId) {
            const previousConversation = loadConversation(lastActiveConversationId);
            finalizeIfSwitchingAway(previousConversation, CONFIG);
        }
        lastActiveConversationId = conversationId;

        // Everything past this point commits to a streaming response — once
        // these headers go out, HTTP status codes can no longer change, so any
        // failure below (unreachable LM Studio, bad model name, etc.) has to be
        // reported as an inline {type:'error'} event instead of a 4xx/5xx.
        const previousSystemMessage = conversation.messages[0];
        conversation.messages[0] = { role: 'system', content: currentPrompt() };
        res.setHeader('Content-Type', 'application/x-ndjson');
        res.setHeader('Cache-Control', 'no-cache');
        if (res.flushHeaders) res.flushHeaders();
        keepAlive(res);

        function sendEvent(event) {
            if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
        }

        if (CONFIG.DEBUG) {
            console.log('🔄 Calling AI API:', CONFIG.AI_API_URL);
            console.log('📦 Model:', CONFIG.MODEL_NAME);
            console.log('💬 User:', message.substring(0, 30));
            if (attachments?.length) console.log('📎 Attachments:', attachments.map(a => a.filename));
        }

        const messageCountBeforeThisTurn = conversation.messages.length;
        const settleQueue=queue.attach(conversationId,()=>res.destroy());let queueCompleted=false;

        try {
            if(queuedMessageId)queue.dispatch(conversation,queuedMessageId,sendEvent);
            else conversation.messages.push({role:'user',content:message,...(attachments?.length?{attachments}:{})});
            // Built once per turn (facts always, retrieved chunks only if the
            // heuristic in retrieval.js thinks they're relevant) and threaded
            // through toolConfig so toolCallLoop.js can inject it fresh on every
            // model call without recomputing it per tool-loop iteration.
            const memoryContext = await buildMemoryContext(message, conversationId, { characterId: conversation.characterId });
            // screenSessionActive comes from the client on every request — it's
            // per-session UI state (is getDisplayMedia currently authorized in
            // THIS browser tab), not something the server can know or persist
            // on its own. tools/handlers/screen.js reads this to decide whether
            // view_screen can actually be fulfilled.
            const toolConfig = { ...CONFIG, publicAnswerProtocol: req.headers['x-companion-answer-protocol'] === '1' ? 1 : 0,
                characterId: conversation.characterId || CONFIG.currentCharacter,
                executionEngine: engine, signal,
                conversationId, memoryContext, memoryRevision: memory.getMemoryRevision?.(),
                nativeAppearance: nativeAppearance(req.body.nativeAppearance ?? conversation.pendingTurn?.nativeAppearance, CONFIG.character),
                screenSessionActive: Boolean(screenSessionActive), screenTextProtocol: req.body.screenTextProtocol === 1 ? 1 : 0,
                scheduledChecksProtocol: req.body.scheduledChecksProtocol === 1 ? 1 : 0,
                installationProtocol: req.body.installationProtocol === 1 ? 1 : 0,
                folderPreparationProtocol: req.body.folderPreparationProtocol === 1 ? 1 : 0,
                installationLocal: ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) };

            await runTurnAndRespond({
                conversation,
                toolConfig,
                sendEvent,
                CONFIG,
                messageCountBeforeThisTurn,
                userTextForMemoryJobs: message,
            });
            queueCompleted=true;
            res.end();

        } catch (error) {
            if (CONFIG.DEBUG) {
                console.error('❌ AI API Error:', error.message);
                console.error('Response:', error.response?.data);
            }

            if ((engine!=='harness'&&!signal.aborted&&!conversation.messages.slice(messageCountBeforeThisTurn).some(item=>item.queuedMessageId)) || !preserveInterrupted(conversation, messageCountBeforeThisTurn, signal.aborted)) {
                conversation.messages.length = messageCountBeforeThisTurn;
                // A failed turn rolls back the prompt refresh too. Tool results
                // retained after an interruption keep their actual prompt context.
                conversation.messages[0] = previousSystemMessage;
            }
            saveConversation(conversation);

            let errorMsg = `⚠️ AI Error: ${error.message}`;
            if (error.code === 'ECONNREFUSED') errorMsg = '⚠️ AI Server not reachable. Make sure LM Studio is running!';
            else if (error.response?.status === 400) errorMsg = `⚠️ ${error.response.data?.error?.message || 'Invalid request format'}`;
            else if (error.response?.status === 401) errorMsg = '⚠️ Authentication failed. Check API key in settings.';
            else if (error.response?.status === 404) errorMsg = '⚠️ Model not found. Check model name in settings.';
            else if (error.code === 'ECONNABORTED') errorMsg = '⚠️ Request timed out. AI server might be busy.';

            conversation.lastError = { at: new Date().toISOString(), operation: 'chat', message: errorMsg.slice(0, 4000) };
            saveConversation(conversation);
            sendEvent({ type: 'error', error: errorMsg });
            res.end();
        } finally {settleQueue(queueCompleted,conversation.pendingTurn?.toolCallId);}
    }));

    // Resumes a conversation that paused on a `need_screen_frame` event. The
    // client has already uploaded the captured frame through the normal
    // attachments endpoint (same as any manual file attach) by the time this
    // is called — `attachment` here is that upload's returned metadata
    // ({filename, storedFilename, size}), not raw image bytes.
    router.post('/chat/continue', serialized(async (req, res) => {
        const CONFIG = getSettings();
        const { conversationId, toolCallId, attachment, screenSessionActive } = req.body;

        if (!conversationId) return res.status(400).json({ error: 'conversationId is required.' });
        if (!toolCallId) return res.status(400).json({ error: 'toolCallId is required.' });

        const conversation = loadConversation(conversationId);
        if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
        if (!conversationMatchesCharacter(conversation, CONFIG.currentCharacter || null)) {
            return res.status(409).json({ error: 'This conversation belongs to another companion.' });
        }

        const pendingCall = pendingToolCalls(conversation.messages).find(call => call.id === toolCallId);
        if (!pendingCall) {
            return res.status(409).json({ error: 'No matching pending tool call on this conversation — it may have already been resolved.' });
        }
        let screenMessages;
        try { screenMessages = await completeScreenCall(conversation, pendingCall, req.body, screenAttachmentsRoot); }
        catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
        const engine = executionEngine(req, CONFIG, conversation.pendingTurn);
        const signal = streamLifetime(res);

        const previousSystemMessage = conversation.messages[0];
        conversation.messages[0] = { role: 'system', content: currentPrompt() };
        res.setHeader('Content-Type', 'application/x-ndjson');
        res.setHeader('Cache-Control', 'no-cache');
        if (res.flushHeaders) res.flushHeaders();
        keepAlive(res);

        function sendEvent(event) {
            if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
        }

        const messageCountBeforeThisTurn = conversation.messages.length;
        const pendingTurn = conversation.pendingTurn;

        // Same shape as the __viewImage injection in toolCallLoop.js — a
        // lightweight tool ack (every tool_call_id needs one) followed by a
        // lean user-role turn carrying the attachment metadata. Expansion into
        // real image bytes happens the normal way, via buildExpandedMessages,
        // the same path any user-uploaded attachment already goes through —
        // no special-casing needed there since this went through the same
        // upload endpoint as a manual attach.
        conversation.messages.push(...screenMessages);
        const settleQueue=queue.attach(conversationId,()=>res.destroy(),pendingTurn?.toolCallId);let queueCompleted=false;

        try {
            const memoryContext = pendingTurn && pendingTurn.memoryRevision === memory.getMemoryRevision?.()
                ? pendingTurn.memoryContext
                : await buildMemoryContext(pendingTurn?.userText || '', conversationId, { characterId: conversation.characterId });
            const toolConfig = { ...CONFIG, publicAnswerProtocol: req.headers['x-companion-answer-protocol'] === '1' ? 1 : 0,
                characterId: conversation.characterId || CONFIG.currentCharacter,
                executionEngine: engine, signal,
                conversationId, memoryContext, memoryRevision: memory.getMemoryRevision?.(),
                nativeAppearance: nativeAppearance(req.body.nativeAppearance ?? conversation.pendingTurn?.nativeAppearance, CONFIG.character),
                screenSessionActive: Boolean(screenSessionActive), screenTextProtocol: req.body.screenTextProtocol === 1 ? 1 : 0,
                scheduledChecksProtocol: req.body.scheduledChecksProtocol === 1 ? 1 : 0,
                installationProtocol: req.body.installationProtocol === 1 ? 1 : 0,
                folderPreparationProtocol: req.body.folderPreparationProtocol === 1 ? 1 : 0,
                installationLocal: ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) };

            await runTurnAndRespond({
                conversation,
                toolConfig,
                sendEvent,
                CONFIG,
                messageCountBeforeThisTurn,
                userTextForMemoryJobs: pendingTurn?.userText,
            });
            queueCompleted=true;
            res.end();

        } catch (error) {
            if (CONFIG.DEBUG) {
                console.error('❌ AI API Error (continue):', error.message);
                console.error('Response:', error.response?.data);
            }

            if ((engine!=='harness'&&!signal.aborted&&!conversation.messages.slice(messageCountBeforeThisTurn).some(item=>item.queuedMessageId)) || !preserveInterrupted(conversation, messageCountBeforeThisTurn, signal.aborted)) {
                conversation.messages.length = messageCountBeforeThisTurn;
                conversation.messages[0] = previousSystemMessage;
                conversation.pendingTurn = pendingTurn;
            }
            saveConversation(conversation);

            conversation.lastError = { at: new Date().toISOString(), operation: 'screen continuation', message: String(error.message).slice(0, 4000) };
            saveConversation(conversation);
            sendEvent({ type: 'error', error: `⚠️ AI Error: ${error.message}` });
            res.end();
        } finally {settleQueue(queueCompleted,conversation.pendingTurn?.toolCallId);}
    }));

    router.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        res.status(error.status || 500).json({ error: error.message });
    });
    return router;
}

module.exports = { makeRouter };
