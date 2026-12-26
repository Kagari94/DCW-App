const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic } = require('./lib/atomicJson');

const AUTH_PATH = path.join(__dirname, 'data', 'auth.json');

function ensureToken() {
    const dir = path.dirname(AUTH_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    if (!fs.existsSync(AUTH_PATH)) {
        const token = crypto.randomBytes(24).toString('hex');
        try {
            writeJsonAtomic(AUTH_PATH, { token }, { exclusive: true });
            console.log('Created the app access token in server/data/auth.json. Local app startup reads it automatically.');
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }

    // Refuse a damaged credential file before mounting authenticated routes.
    // The same saved value is shared by clients and the local stop helper.
    let token;
    try { token = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8'))?.token; }
    catch { throw new Error('Could not read server/data/auth.json. Restore the saved token or rename the file before restarting.'); }
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(token))
        throw new Error('Invalid token in server/data/auth.json. Restore the saved token or rename the file before restarting.');
    require('./lib/diagnostic-logs.cjs').registerSecret(token);
    console.log('App authentication enabled; the token is retained in server/data/auth.json.');
    return token;
}

const currentToken = ensureToken();
const expectedToken = Buffer.from(currentToken);

// Constant-time comparison so response timing can't reveal how much of a
// guessed token matched. Length differences are rejected up front (the length
// itself isn't secret: tokens are generated at a fixed size).
function tokenMatches(provided) {
    if (typeof provided !== 'string') return false;
    const candidate = Buffer.from(provided);
    return candidate.length === expectedToken.length && crypto.timingSafeEqual(candidate, expectedToken);
}

function requireAuth(req, res, next) {
    if (!tokenMatches(req.headers['x-app-token'])) {
        return res.status(401).json({ error: 'Unauthorized — missing or incorrect access token.' });
    }
    next();
}

module.exports = { requireAuth, getToken: () => currentToken };
