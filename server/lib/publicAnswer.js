const { appendReasoning } = require('./openRouterTuning');
const instructions = '\nPublic answer contract: keep private thinking in the provider reasoning channel, never in answer text. ' +
    'Your final user-facing reply must begin with exactly one valid expression tag from the system list. ' +
    'Earlier assistant messages may contain an interrupted plan; do not imitate those as a final answer. ' +
    'If the task needs a tool, issue the tool call and use its result instead of ending with a plan to call it.';
const repair = '\nThe previous generation did not produce a valid public answer. Continue the current request with actual tool calls if needed, or give the final answer with its required expression tag. Keep private planning out of answer text. Preserve completed tool results and do not repeat completed actions.';
class IncompleteAnswerError extends Error {
    constructor(message = 'The model returned thinking or an incomplete plan instead of a final answer.') {
        super(message);this.code = 'INCOMPLETE_PUBLIC_ANSWER';
    }
}
const tagged = content => /^\s*<expression>[a-z_]+<\/expression>/i.test(content);
function answerDelta(part) {
    if (['analysis', 'reasoning', 'thinking'].includes(part.channel)) return '';
    if (typeof part.content === 'string') return part.content;
    if (Array.isArray(part.content)) return part.content.filter(block => ['text', 'output_text'].includes(block.type) && typeof block.text === 'string').map(block => block.text).join('');
    return '';
}
function collectReasoning(target, part) {
    appendReasoning(target.details, part.reasoning_details);
    for (const field of ['reasoning', 'reasoning_content']) if (typeof part[field] === 'string') target[field] = (target[field] || '') + part[field];
}
function reasoningFields(value) {
    if (value.details.length) return { reasoning_details: value.details };
    // Keep the provider's original alias for replay; never use it as content.
    if (value.reasoning_content) return { reasoning_content: value.reasoning_content };
    if (value.reasoning) return { reasoning: value.reasoning };
    return {};
}
function validateAnswer(content, calls, required, reasoning) {
    if (calls?.length) return;
    if (required && !tagged(content)) throw new IncompleteAnswerError();
    if (!content && Object.keys(reasoning).length) throw new IncompleteAnswerError('The model returned reasoning without a final answer.');
}
module.exports = { instructions, repair, tagged, answerDelta, collectReasoning, reasoningFields, validateAnswer, IncompleteAnswerError };
