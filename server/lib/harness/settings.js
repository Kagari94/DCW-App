// Idle engines have no active model session. -1 retains one until shutdown;
// 0 releases it after each reply, positive values are idle minutes.
// consoleCommands: 'ask' prompts for every command; 'allow' grants console
// commands in this workspace without a prompt, so a machine can be set up once
// and keep shell access across restarts.
const DEFAULTS = { enabled: true, timeoutMinutes: 10, maxModelRequests: 24, contextWindow: 0, keepWarmMinutes: -1,
    consoleCommands: 'ask' };
function validate(value, previous = DEFAULTS) {
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)))
        throw Object.assign(new Error('Invalid automation settings.'), { status: 400 });
    const result = { ...DEFAULTS, ...previous, ...value };
    if (typeof result.enabled !== 'boolean' || !Number.isInteger(result.timeoutMinutes) ||
        result.timeoutMinutes < 1 || result.timeoutMinutes > 60 || !Number.isInteger(result.maxModelRequests) ||
        result.maxModelRequests < 4 || result.maxModelRequests > 64)
        throw Object.assign(new Error('Use a 1–60 minute limit and 4–64 model requests.'), { status: 400 });
    if (!Number.isInteger(result.contextWindow) || (result.contextWindow !== 0 &&
        (result.contextWindow < 4096 || result.contextWindow > 4194304)))
        throw Object.assign(new Error('Context tokens must be 0 (automatic) or 4096–4194304.'), { status: 400 });
    if (!Number.isInteger(result.keepWarmMinutes) || result.keepWarmMinutes < -1 || result.keepWarmMinutes > 1440)
        throw Object.assign(new Error('Keep warm must be -1 (until shutdown), 0 (off), or 1-1440 idle minutes.'), { status: 400 });
    if (result.consoleCommands !== 'ask' && result.consoleCommands !== 'allow')
        throw Object.assign(new Error('Console commands must be ask or allow.'), { status: 400 });
    return { enabled: result.enabled, timeoutMinutes: result.timeoutMinutes, maxModelRequests: result.maxModelRequests,
        contextWindow: result.contextWindow, keepWarmMinutes: result.keepWarmMinutes,
        consoleCommands: result.consoleCommands };
}
module.exports = { DEFAULTS, validate };
