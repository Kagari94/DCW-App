const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);

function precision(settings) {
    const value = settings.pocketTts?.quantization ?? 'full';
    if (!['full', 'int8'].includes(value))
        throw Object.assign(new Error('Pocket TTS precision must be full or int8.'), { status: 400 });
    return value;
}
function localEndpoint(settings) {
    const url = new URL(settings.pocketTts?.baseUrl || 'http://localhost:8000');
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
        url.pathname === '/' && !url.search && !url.username && !url.password ? url : null;
}
async function processControl(action, port, expected = {}) {
    if (process.platform !== 'win32') throw new Error('Changing local Pocket TTS precision is currently supported on Windows.');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(__dirname, 'pocketTtsProcess.ps1'), '-Action', action, '-Port', String(port)];
    if (action === 'Stop') args.push('-ExpectedProcessId', String(expected.pid), '-ExpectedStartedAt', expected.startedAt);
    const { stdout } = await execute('powershell.exe', args, { windowsHide: true, timeout: 15000, maxBuffer: 16384 });
    return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}
module.exports = { precision, localEndpoint,
    inspect: port => processControl('Inspect', port),
    stop: (port, expected) => processControl('Stop', port, expected) };
