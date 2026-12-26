// Loaded only by the pinned background Harness runtime, never by the normal chat loop.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

// The parent pins the runtime location; isolated upgrade checks use their own
// dependency graph rather than mixing tools from the live installed version.
const runtimeRequire = createRequire(process.env.COMPANION_HARNESS_RUNTIME
    ? path.join(process.env.COMPANION_HARNESS_RUNTIME, 'package.json') : new URL('../../harness-runtime/package.json', import.meta.url));
const { defineTool, validateJsonSchemaValue, assertSupportedJsonSchema } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-tools')).href);
import schemaBridge from './schema.js';

const fullAccess = process.env.DSH_PERMISSION_MODE === 'danger-full-access';
const windowsAccess = process.platform === 'win32' && !fullAccess ? await Promise.all([
    import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-sandbox-windows-acl')).href),
    import('./windowsWritableRoots.mjs'),
    import('./externalAclGrant.mjs'),
    import('./consoleState.js'),
]) : null;

export const name = 'companion-prototype';
export const inject = ['tools'];

export function apply(ctx) {
    if (windowsAccess) {
        const [acl, { installWindowsWritableRoots }, { externalGrantFactory }, { default: consoleState }] = windowsAccess;
        ctx.inject(['sandbox'], scope => installWindowsWritableRoots(scope, { ...acl,
            AclWriteGrant: externalGrantFactory(acl, process.env.COMPANION_HARNESS_RUNTIME || fileURLToPath(new URL('../../harness-runtime/', import.meta.url)), process.env.COMPANION_HARNESS_GRANTS_DIRECTORY) }, {
            report: state => consoleState.writeConsoleState(process.env.COMPANION_HARNESS_CONSOLE_STATUS, state),
            warn: text => ctx.logger.warn('%s', text),
        }));
    }
    const chat = process.env.COMPANION_HARNESS_MODE === 'chat';
    const allowed = new Set(['pwsh', 'bash']);
    if (chat) {
        const headers = { Authorization: 'Bearer ' + process.env.COMPANION_HARNESS_KEY };
        // Boot composition must register tools synchronously, before ACP can create
        // an agent scope. The parent writes only public schemas to this private
        // profile-adjacent file; tool execution still uses the authenticated bridge.
        const definitions = JSON.parse(runtimeRequire('node:fs').readFileSync(process.env.COMPANION_HARNESS_SCHEMAS, 'utf8'));
        for (const definition of definitions) {
            const tool = definition.function;
            if (!tool || allowed.has(tool.name)) throw new Error('Duplicate companion tool name.');
            allowed.add(tool.name);
            const parameters = schemaBridge.presentation(tool.parameters);
            assertSupportedJsonSchema(parameters);
            ctx.tools.register({
                name: tool.name, description: tool.description, parameters,
                output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
                isConcurrencySafe: () => false,
                async execute(args, exec) {
                    const violations = validateJsonSchemaValue(parameters, args, '');
                    if (violations.length) throw new Error('Invalid tool arguments: ' + violations.join('; '));
                    const result = await fetch(process.env.COMPANION_HARNESS_BRIDGE + '/tool', {
                        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name: tool.name, args, callId: exec.callId }), signal: exec.signal,
                    });
                    if (!result.ok) throw new Error('Companion tool bridge failed.');
                    return JSON.stringify(await result.json());
                },
            });
        }
        void fetch(process.env.COMPANION_HARNESS_BRIDGE + '/ready', {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ tools: [...allowed] }),
        }).catch(error => ctx.logger.error('Companion tool readiness failed: %s', error.message));
    } else {
    allowed.add('companion_list_outfits');
    ctx.tools.register(defineTool({
        name: 'companion_list_outfits',
        description: 'Read the displayed companion\'s saved outfits. This prototype cannot change them.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(_args, exec) {
            const response = await fetch(process.env.COMPANION_HARNESS_BRIDGE + '/outfits', {
                headers: { Authorization: 'Bearer ' + process.env.COMPANION_HARNESS_KEY },
                signal: exec.signal,
            });
            if (!response.ok) throw new Error('Companion outfit bridge is unavailable.');
            return JSON.stringify(await response.json());
        },
    }));
    }

    // Monotonic guard: approvals cannot expand automation's capability set.
    ctx.tools.guard(exec => {
        if (!allowed.has(exec.name))
            return 'This capability is unavailable in the companion.';
        if (exec.arguments?.sandbox_permissions && exec.arguments.sandbox_permissions !== 'use_default')
            return 'Sandbox escalation is disabled in automation.';
    });
    ctx.on('tools/pre-execute', async (exec, next) => {
        if (allowed.has(exec.name) && exec.name !== 'pwsh' && exec.name !== 'bash') return next();
        if (exec.name !== 'pwsh' && exec.name !== 'bash')
            return { kind: 'deny', reason: 'This capability is unavailable in the companion.' };
        if (exec.arguments?.sandbox_permissions && exec.arguments.sandbox_permissions !== 'use_default')
            return { kind: 'deny', reason: 'Sandbox escalation is disabled in automation.' };
        // Use Harness's audited one-shot approval service, answered by our ACP client.
        return { kind: 'ask', reason: fullAccess ? 'Run this exact command with Full access.' : 'Run this exact command inside the workspace sandbox.' };
    });
}
