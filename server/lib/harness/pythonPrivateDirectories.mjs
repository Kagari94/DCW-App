import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./pythonPrivateRunner.mjs', import.meta.url));

// Keep the upstream runner and its token/grant checks intact. This prefix only
// supplies process-local Python startup context for the exact live root set.
export function withPythonPrivateDirectories(argv, roots) {
    const flag = name => argv[argv.indexOf(name) + 1];
    if (flag('--mode') !== 'workspace-write') return argv;
    if (!argv.includes('--write-sid') || !argv.includes('--temp-write-sid'))
        throw Error('Python sandbox compatibility requires an owned session with explicit workspace/temp capabilities.');
    if (typeof argv[1] !== 'string' || path.basename(argv[1]) !== 'runner.js' || !roots.length || roots.length > 18 || roots.some(p => !path.isAbsolute(p)))
        throw Error('Unexpected pinned Windows sandbox runner contract. Command did not start.');
    return [argv[0], runner, JSON.stringify({ version: 1, runner: argv[1], roots }), ...argv.slice(2)];
}

export function pythonDirectoryEnvironment({ roots, writeSid, temp, tempSid }, env = process.env) {
    if (!/^S-1-4-\d+(?:-\d+)+$/.test(writeSid) || !/^S-1-4-\d+(?:-\d+)+$/.test(tempSid) || !path.isAbsolute(temp))
        throw Error('Invalid live Python sandbox capability context.');
    const assets = fileURLToPath(new URL('./python/', import.meta.url));
    const prior = Object.entries(env).find(([name]) => name.toLowerCase() === 'pythonpath')?.[1];
    return { PYTHONPATH: [assets, ...(prior ? prior.split(path.delimiter).filter(item => path.resolve(item).toLowerCase() !== assets.toLowerCase()) : [])].join(path.delimiter),
        COMPANION_PYTHON_PRIVATE_DIRS: JSON.stringify({ version: 1, roots: [...roots.map(directory => ({ path: directory, sid: writeSid })), { path: temp, sid: tempSid }] }) };
}
