const skills = require('./skills');
const { chatTuning } = require('./openRouterTuning');
// ============================================
// server/lib/toolCallLoop.js — model-agnostic tool-calling round-trip loop
// ============================================
const axios = require('axios');
const { runToolLoop } = require('./toolLoop');
const { getToolDefinitions, getToolHandlers } = require('../tools');
const { buildExpandedMessages } = require('./attachmentProcessor.js');
const { defaultHttpAgent, getHttpsAgent } = require('./httpAgents.js');
const { readCharacter } = require('./characters.js');
const { isSimpleSocialTurn, requestContextStats } = require('./chatContext.js');
const { createReliability, currentTurnStart } = require('./agent/reliability');
const { fitContext } = require('./harness/context');

function isConnectionReset(err) {
    return err.code === 'ECONNRESET' || err.message === 'socket hang up';
}

// Injected fresh on every model call so the model always knows today's real
// date — a static system prompt read once at server startup would otherwise
// leave it permanently anchored to its training cutoff, with no way to know
// time has passed at all. Kept out of the persisted conversation (never
// pushed onto `messages` itself) so it can't go stale in saved history.
function withCurrentDateTime(messages) {
    const now = new Date();
    const formatted = now.toLocaleString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: 'short',
    });

    const dateNote =
        `Current date and time: ${formatted}. Use this for any question involving ` +
        `today's date, the current time, or relative time references ("this year", ` +
        `"recently", "currently", etc). Do not rely on your training data for what ` +
        `the current date is — it is outdated. For anything requiring up-to-date facts ` +
        `(news, prices, current events), use web_search rather than assuming from memory.`;

    if (!messages.length || messages[0].role !== 'system') {
        throw new Error('Conversation must begin with a system message.');
    }

    return [
        {
            ...messages[0],
            content: `${messages[0].content}\n\n${dateNote}`,
        },
        ...messages.slice(1),
    ];
}

function withMemoryContext(messages, memoryContextText) {
    if (!memoryContextText) return messages;

    if (!messages.length || messages[0].role !== 'system') {
        throw new Error('Conversation must begin with a system message.');
    }

    return [
        {
            ...messages[0],
            content: `${messages[0].content}\n\n${memoryContextText}`,
        },
        ...messages.slice(1),
    ];
}

const MAX_ITERATIONS = 6; // raised from 4 — image-viewing workflows (list -> view -> rename) add extra hops

function withCharacterContext(messages, characterId, lookup = readCharacter) {
    if (!characterId) return messages;
    const character = lookup(characterId);
    if (!character || character.legacy) return messages;
    const animations = character.animations.filter(item => !item.name.startsWith('idle_') && !item.name.startsWith('flourish_'));
    const base = messages[0].content;
    const prompt = animations.length
        ? base.replace(/The available animations are: ([^\n]+)/,
            (_line, common) => `The available animations are: ${common.replace(/\.$/, '')}, ${animations.map(item => item.name).join(', ')}.`)
        : base;
    const identity = `You are ${character.name}, the currently selected companion.` +
        (character.personality ? `\nYour character-specific personality and manner: ${character.personality}` : '');
    const outfit = character.outfits?.find(item => item.id === character.activeOutfit);
    const appearance = outfit ? `\nCurrent outfit: ${outfit.name}. Use list_outfits to discover saved outfits and change_outfit when the user asks or agrees.` : '';
    return [{ ...messages[0], content: `${prompt}\n\n${identity}${appearance}` }, ...messages.slice(1)];
}

// One streaming attempt. Resolves with the assembled assistant message.
// `onFirstDelta` fires the moment any content reaches the client — the
// caller uses it to know whether a retry is still safe (see callModel).
function streamOnce(requestBody, config, onContentDelta, onFirstDelta) {
    return axios.post(config.AI_API_URL, requestBody, {
        headers: {
            'Content-Type': 'application/json',
            ...(config.API_KEY && { Authorization: `Bearer ${config.API_KEY}` }),
        },
        responseType: 'stream',
        signal: config.signal,
        httpAgent: defaultHttpAgent,
        // CA_CERT_PATH lets a specific provider (e.g. a LAN endpoint behind
        // a self-signed reverse proxy) pin trust to one cert, without
        // weakening verification for every other HTTPS call. See
        // settings.js's deriveModelConfig and httpAgents.js.
        httpsAgent: getHttpsAgent(config.CA_CERT_PATH),
        proxy: false, // else axios silently honors HTTP_PROXY/HTTPS_PROXY env
                      // vars — same reasoning as tools/handlers/web.js
    }).then(response => new Promise((resolve, reject) => {
        // Share the provider parser with Harness: byte boundaries, trailing SSE
        // frames and reasoning separation must behave identically in both engines.
        let message, settled = false, emitted = false;
        const observer = require('./harness/modelStream').modelStream({
            requireExpression: config.publicAnswerProtocol === 1, secret: config.API_KEY,
            delta: text => { if (!emitted) { emitted = true;onFirstDelta(); }onContentDelta?.(text); },
            complete: value => { message = value; },
        });
        const fail = error => { if (settled) return;settled = true;reject(error);response.data.destroy(); };
        response.data.on('data', chunk => { if (settled) return;try { observer.feed(chunk); } catch (error) { fail(error); } });
        response.data.on('end', () => {
            if (settled) return;
            try { observer.finish();settled = true;resolve(message); } catch (error) { fail(error); }
        });
        response.data.on('error', fail);
        response.data.on('close', () => {
            if (!settled) fail(Object.assign(Error('The model stream closed before completion.'), { code: config.signal?.aborted ? 'ABORT_ERR' : 'ECONNRESET' }));
        });
    }));
}

async function prepareMessages(messages, config) {
    // Expanded fresh on every call, not once upfront — this is what lets a
    // tool (like view_image) inject a new lean attachment mid-loop and have
    // it actually reach the model on the very next call, while what gets
    // persisted (`messages`, mutated below) stays lean path-only metadata.
    const expanded = await buildExpandedMessages(messages, config.conversationId);
    const withDate = withCurrentDateTime(expanded.map(({queuedMessageId,...message})=>message));
    let expandedMessages = withMemoryContext(withCharacterContext(withDate, config.characterId), config.memoryContext);
    const appearance = config.nativeAppearance;
    const outfitNote = appearance ? '\nNative character outfits: ' + JSON.stringify(appearance.outfits) +
        '\nCurrent native outfit ID: ' + appearance.activeOutfit + '. Use list_outfits/change_outfit for outfit changes.' : '';
    expandedMessages = [{ ...expandedMessages[0], content: expandedMessages[0].content + outfitNote + skills.context() }, ...expandedMessages.slice(1)];

    if (config.DEBUG) {
        const last = expandedMessages[expandedMessages.length - 1];
        if (Array.isArray(last?.content)) {
            console.log('📤 Multimodal content being sent to model:', last.content.map(part =>
                part.type === 'image_url'
                    ? `image_url (${part.image_url.url.length} chars)`
                    : `text (${part.text.length} chars)`
            ));
        }
    }

    if (config.publicAnswerProtocol === 1) expandedMessages = [{ ...expandedMessages[0], content: expandedMessages[0].content + require('./publicAnswer').instructions }, ...expandedMessages.slice(1)];
    return expandedMessages;
}

async function callModel(messages, config, onContentDelta) {
    const agent = config.agentReliability;
    agent?.assertProgress();
    const toolDefinitions = isSimpleSocialTurn(messages) ? [] : (agent?.catalog.visible() || getToolDefinitions());
    // Rebuild at the actual request boundary, including safe repair retries, so
    // corrections accepted during a previous attempt can steer the next one.
    const buildRequest = async () => {
        config.consumeQueuedMessages?.();
        const expandedMessages = await prepareMessages(messages, config);

        let requestBody = {
            ...chatTuning(config),
            model: config.MODEL_NAME,
            messages: expandedMessages,
            tools: toolDefinitions.length > 0 ? toolDefinitions : undefined,
            stream: true,
        };
        if (agent) {
            requestBody.messages[0] = { ...requestBody.messages[0], content: requestBody.messages[0].content + agent.instructions };
            const window = await require('./harness/context').resolveContextWindow(config, config.signal);
            requestBody = fitContext(requestBody, window, Math.min(config.activeRequestStart ?? Infinity,currentTurnStart(requestBody.messages)),
                { workingContext: agent.workingContext() }).body;
        }
        if (config.DEBUG) console.log('AI request context:', requestContextStats(requestBody));
        return requestBody;
    };
    let requestBody=await buildRequest();

    // A dropped connection is only safely retryable while NOTHING has been
    // streamed to the client yet — once deltas are out, replaying the call
    // would duplicate text mid-reply on screen. `emitted` tracks that.
    let emitted = false;
    const markEmitted = () => { emitted = true; };

    try {
        return await streamOnce(requestBody, config, onContentDelta, markEmitted);
    } catch (err) {
        if (err.code === 'INCOMPLETE_PUBLIC_ANSWER' && !emitted) {
            requestBody=await buildRequest();
            const retryBody = { ...requestBody, messages: [{ ...requestBody.messages[0], content: requestBody.messages[0].content + require('./publicAnswer').repair }, ...requestBody.messages.slice(1)] };
            return await streamOnce(retryBody, config, onContentDelta, markEmitted);
        }
        if (!isConnectionReset(err) || emitted) throw err;

        if (config.DEBUG) {
            console.log('🔁 Model stream dropped before any output, retrying once...');
        }
        return await streamOnce(await buildRequest(), config, onContentDelta, markEmitted);
    }
}

// `messages` is now expected to be the LEAN, persisted-form array
// (conversation.messages itself, mutated directly) — not a pre-expanded
// copy. Expansion happens fresh inside callModel on every iteration.
//
// Return shape is one of two things now:
//   { message, uiEvents }                          — normal completion
//   { needsScreenFrame: { toolCallId }, uiEvents }  — paused, waiting on
//                                                      the client (see below)
function runWithTools(messages, config, onContentDelta) {
    if (config.executionEngine === 'harness' && config.automation?.enabled !== false)
        return require('./harness/chat').runHarnessChat(messages, config, onContentDelta);
    const agent = createReliability(messages, getToolDefinitions(config));
    return runToolLoop(messages, { ...config, agentReliability: agent }, onContentDelta, {
        callModel, toolHandlers: getToolHandlers(), maxIterations: MAX_ITERATIONS,
    });
}

module.exports = { runWithTools, withCharacterContext, prepareMessages };
