// Launched only through the Windows confined argv prefix. Importing the pinned
// runner below still owns validation, restricted execution, cancellation/stdio.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pythonDirectoryEnvironment } from './pythonPrivateDirectories.mjs';

try {
    const spec = JSON.parse(process.argv[2]), args = process.argv.slice(3);
    const require = createRequire(process.env.COMPANION_HARNESS_RUNTIME ? path.join(process.env.COMPANION_HARNESS_RUNTIME, 'package.json') : new URL('../../harness-runtime/package.json', import.meta.url));
    const expected = require.resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner');
    if (spec.version !== 1 || path.resolve(spec.runner) !== path.resolve(expected) || !Array.isArray(spec.roots) || !spec.roots.length || spec.roots.length > 18 || spec.roots.some(p => typeof p !== 'string' || !path.isAbsolute(p)))
        throw Error('Invalid confined Python runner request.');
    const flag = name => { const at=args.indexOf(name);if (at < 0 || at >= args.indexOf('--')) throw Error('Missing confined runner flag: '+name);return args[at+1]; };
    if (flag('--mode') !== 'workspace-write') throw Error('Python compatibility is limited to workspace-write.');
    Object.assign(process.env, pythonDirectoryEnvironment({ roots: spec.roots, writeSid: flag('--write-sid'), temp: flag('--temp'), tempSid: flag('--temp-write-sid') }));
    process.argv = [process.execPath, expected, ...args];
    await import(pathToFileURL(expected).href);
} catch (error) {
    process.stderr.write('windows-acl-run: Python compatibility setup failed; command did not start: ' + error.message + '\n');
    process.exitCode = 127;
}
