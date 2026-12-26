const path = require('node:path');
const { resolvePowerShell } = require('./consoleEnvironment');

const DISABLED = [
    'authorization', 'deepseek-account', 'credentials', 'plugin-manager', 'tool-plugin-manager',
    'deepseek-llm-api-extensions', 'plugin-package-inventory-deepseek', 'session-log-deepseek',
    'otel', 'session-telemetry-otel', 'session-title-llm', 'settings', 'config-editor',
    'tool-fs', 'tool-fs-search', 'tool-web', 'tool-jobs',
    'tool-skill', 'skill-filesystem', 'agent-instructions', 'tool-working-directory',
    'tool-subagent', 'tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent-fork',
    'tool-goal', 'tool-todo', 'tool-workflow', 'plan-mode', 'llm-deepseek', 'llm-deepseek-account',
];

function profile({ workspace, bridgeUrl, chat = false, contextWindow = 32768, additionalWritableRoots = [], fullAccess = false }) {
    const pwshPath = resolvePowerShell();
    return [
        ...DISABLED.map(id => ({ id, disabled: true })),
        { id: 'sandbox-policy', config: { mode: fullAccess ? 'danger-full-access' : 'workspace-write', workspaceRoot: workspace,
            ...(additionalWritableRoots.length ? { additionalWritableRoots } : {}) } },
        ...(pwshPath ? [{ id: 'pwsh-sandbox', config: { pwshPath } }] : []),
        { id: process.platform === 'win32' ? 'tool-pwsh' : 'tool-bash',
            config: { enableRunInBackground: false, promoteOnTimeout: false } },
        { id: 'approval', config: { policy: 'ask' } },
        // The gateway injects app history which Harness cannot measure/compact.
        { id: 'compaction-basic', config: { auto: !chat } },
        { id: 'llm-pi-ai', config: { providers: { 'companion-prototype': {
            api: 'openai-completions', baseURL: bridgeUrl + '/v1', apiKeyEnv: 'COMPANION_HARNESS_KEY',
            retryPolicy: { mode: 'normal', maxRetries: 0 },
            models: [{ id: 'companion-model', name: 'Configured companion model',
                contextWindow, maxTokens: 4096, reasoningEfforts: false }],
        } } } },
        { id: 'acp', config: { provider: 'companion-prototype', model: 'companion-model' } },
        { id: 'system-prompt', config: { personaPrefix: chat ?
            'Carry out the current companion request using available tools. ' +
            'When asked to make a file, actually create it with write_workspace_file or console tools, ' +
            'then publish_file. Prefer self-contained HTML with embedded CSS/JS when one HTML file is requested. ' +
            'Do not substitute long code snippets or descriptions of capabilities for requested work. ' +
            'Use normal conversational replies when no action is requested. Report failures honestly. ' +
            'Console commands require approval; sandbox escalation is unavailable.' :
            'You are the companion automation prototype. Complete only the user\'s task. ' +
            'Use pwsh (Windows) or bash to work in the provided workspace. Every command requires approval. ' +
            'Never request sandbox escalation, inspect credentials, or access unrelated personal files. ' +
            (fullAccess ? 'Console commands use the current Windows account\'s file access. ' :
                'Writes are confined to the workspace and explicitly configured additional writable directories. ') +
            'You can also call companion_list_outfits. ' +
            'Report actual tool results and failures; do not claim unperformed work.' } },
        { insert: [{ id: 'companion-prototype',
            name: path.join(__dirname, 'plugin.mjs').replaceAll('\\', '/') }] },
    ];
}

function childEnvironment({ home, bridgeUrl, bridgeKey, chat = false, schemas, runtimeRoot, consoleStatusFile, grantsDirectory, fullAccess = false }) {
    require('../diagnostic-logs.cjs').registerSecret(bridgeKey);
    const env = {};
    // The model provider key and personal backend auth never enter the runtime environment.
    for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT',
        'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOMEDRIVE', 'HOMEPATH',
        'ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)', 'COMPANION_LOG_ROOT']) {
        if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    // Windows environment names are case-insensitive; the pinned shell resolver
    // reads PATH explicitly. Normalize Path-only environments on a different PC.
    if (!env.PATH && env.Path) env.PATH = env.Path;
    delete env.Path;
    return { ...env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
        DSH_PERMISSION_MODE: fullAccess ? 'danger-full-access' : 'workspace-write',
        COMPANION_HARNESS_BRIDGE: bridgeUrl,
        COMPANION_HARNESS_KEY: bridgeKey, COMPANION_HARNESS_MODE: chat ? 'chat' : 'task',
        ...(schemas ? { COMPANION_HARNESS_SCHEMAS: schemas } : {}),
        ...(consoleStatusFile ? { COMPANION_HARNESS_CONSOLE_STATUS: consoleStatusFile } : {}),
        ...(grantsDirectory ? { COMPANION_HARNESS_GRANTS_DIRECTORY: grantsDirectory } : {}),
        ...(runtimeRoot ? { COMPANION_HARNESS_RUNTIME: runtimeRoot } : {}), NO_COLOR: '1' };
}

module.exports = { profile, childEnvironment };
