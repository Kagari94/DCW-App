// Bounded ACP JSON-RPC transport. The child owns no listener or browser window.
const { StringDecoder } = require('node:string_decoder');

class HarnessTransport {
    constructor(child, { onUpdate = () => {}, onPermission = async () => null } = {}) {
        this.child = child;
        this.pending = new Map();
        this.sequence = 0;
        this.closed = false;
        this.tail = '';
        const decoder = new StringDecoder('utf8');
        let buffer = '';
        child.stdout.on('data', chunk => {
            buffer += decoder.write(chunk);
            if (Buffer.byteLength(buffer) > 4 * 1024 * 1024) {
                this.fail(new Error('Harness protocol output exceeded its limit.'));
                return;
            }
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                let message;
                try { message = JSON.parse(line); }
                catch { this.fail(new Error('Invalid Harness protocol output.')); return; }
                if (!message || typeof message !== 'object' || Array.isArray(message)) {
                    this.fail(new Error('Invalid Harness protocol envelope.'));
                    return;
                }
                if (message.method === 'session/update') {
                    try { onUpdate(message.params); }
                    catch { this.fail(new Error('Invalid Harness session update.')); return; }
                }
                else if (message.method && Object.hasOwn(message, 'id')) {
                    if (message.method !== 'session/request_permission') {
                        this.write({ jsonrpc: '2.0', id: message.id,
                            error: { code: -32601, message: 'Unsupported client operation.' } });
                        continue;
                    }
                    Promise.resolve(message.method === 'session/request_permission'
                        ? onPermission(message.params) : null)
                        .then(optionId => this.write({ jsonrpc: '2.0', id: message.id,
                            result: { outcome: optionId
                                ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } }))
                        .catch(() => this.write({ jsonrpc: '2.0', id: message.id,
                            result: { outcome: { outcome: 'cancelled' } } }));
                } else if (Object.hasOwn(message, 'id')) {
                    const request = this.pending.get(message.id);
                    if (!request) continue;
                    this.pending.delete(message.id);
                    clearTimeout(request.timer);
                    if (message.error) request.reject(new Error(message.error.message || 'Harness request failed.'));
                    else request.resolve(message.result);
                }
            }
        });
        const diagnostic = require('../diagnostic-logs.cjs').getLogs().open('Harness', 'runtime-' + (child.pid || 'starting'));
        const stderrDecoder = new (require('node:string_decoder').StringDecoder)('utf8');
        child.stderr.on('data', chunk => { const text = stderrDecoder.write(chunk);this.tail = (this.tail + text).slice(-8000);diagnostic.write(text); });
        child.once('error', error => diagnostic.write('Runtime failed to start: ' + error.message + '\n'));
        child.once('close', (code, signal) => { diagnostic.write(stderrDecoder.end());diagnostic.write('Exit: ' + code + ' signal: ' + signal + '\n');diagnostic.close(); });
        child.on('error', error => this.fail(error));
        child.on('exit', code => this.fail(new Error(`Harness exited (${code}). ${this.tail.slice(-1800)}`)));
        child.stdin.on('error', error => this.fail(error));
    }

    write(message) {
        if (!this.closed) this.child.stdin.write(JSON.stringify(message) + '\n');
    }

    request(method, params, timeoutMs = 30000) {
        if (this.closed) return Promise.reject(new Error('Harness is not running.'));
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Harness ${method} timed out.`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.write({ jsonrpc: '2.0', id, method, params });
        });
    }

    notify(method, params) { this.write({ jsonrpc: '2.0', method, params }); }

    fail(error) {
        if (this.closed) return;
        this.closed = true;
        for (const request of this.pending.values()) {
            clearTimeout(request.timer);
            request.reject(error);
        }
        this.pending.clear();
    }

    close() {
        this.closing ||= this.closeRuntime();
        return this.closing;
    }

    async closeRuntime() {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return;
        this.child.stdin.end();
        await Promise.race([
            new Promise(resolve => this.child.once('exit', resolve)),
            new Promise(resolve => setTimeout(resolve, 2500)),
        ]);
        if (this.child.exitCode === null && this.child.signalCode === null) {
            this.child.kill();
            await Promise.race([
                new Promise(resolve => this.child.once('exit', resolve)),
                new Promise(resolve => setTimeout(resolve, 2500)),
            ]);
        }
        if (this.child.exitCode === null && this.child.signalCode === null) {
            throw new Error('Harness shutdown could not be confirmed. No new task will start.');
        }
    }
}

module.exports = { HarnessTransport };
