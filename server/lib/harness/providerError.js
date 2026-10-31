// Read only a bounded provider error message, never Axios config/request objects
// (which contain credentials). Streaming error bodies must not stall chat cleanup.
async function errorBody(data) {
    if (!data?.on) {
        if (Buffer.isBuffer(data)) data = data.toString('utf8');
        if (typeof data === 'string') {
            try { return JSON.parse(data.slice(0, 8192)); } catch { return null; }
        }
        return data;
    }
    return new Promise(resolve => {
        let size = 0, chunks = [], settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            data.off('data', receive); data.off('end', finish); data.off('error', finish);
            data.destroy();
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch { resolve(null); }
        };
        const receive = chunk => {
            const bytes = Buffer.from(chunk);
            size += bytes.length;
            if (size > 8192) { chunks = []; finish(); }
            else chunks.push(bytes);
        };
        const timer = setTimeout(finish, 1000);
        data.on('data', receive); data.once('end', finish); data.once('error', finish);
    });
}
async function providerError(error, apiKey = '') {
    const status = error.response?.status;
    if (!status) return null;
    const body = await errorBody(error.response.data);
    let message = body?.error?.message ?? body?.message;
    if (typeof message !== 'string') message = '';
    if (apiKey) message = message.replaceAll(apiKey, '[redacted]');
    message = message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/sk-[\w-]{12,}/g, '[redacted]')
        .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 600).trim();
    return `Model provider returned HTTP ${status}.` + (message ? ` ${message}` : '');
}

// ACP wraps bridge errors in an internal runtime prefix. Expose the bounded
// bridge message to the user while retaining unrelated runtime failures intact.
function taskErrorMessage(error) {
    const text = String(error?.message || error).slice(-2500);
    const start = text.indexOf('{"message":');
    if (start >= 0) {
        try {
            const detail = JSON.parse(text.slice(start));
            if (detail.type === 'prototype_error' && typeof detail.message === 'string') return detail.message;
        } catch { /* Preserve runtime errors which are not this bridge envelope. */ }
    }
    return text;
}
module.exports = { providerError, taskErrorMessage };
