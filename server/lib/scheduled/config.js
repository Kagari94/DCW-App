const { createHash } = require('node:crypto');

// Keep recurring work small on the laptop. These limits also bound the review
// card, saved baselines and provider usage; increasing one requires UI review.
const LIMITS = Object.freeze({ tasks: 20, minMinutes: 5, pages: 3, requests: 2,
    timeoutMs: 60000, dailyRequests: 96, items: 500, runs: 20,
    notifications: 100, days: 30, evidence: 8000, storageBytes: 20 * 1024 * 1024 });
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
function text(value, name, max) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`Enter ${name} (up to ${max} characters).`);
    return value.trim();
}
function canonicalUrl(value) {
    let url;
    try { url = new URL(value); } catch { throw invalid('Enter a complete public http(s) source URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !['', '80', '443'].includes(url.port) || url.href.length > 2048) throw invalid('Only public HTTP(S) URLs without credentials on standard ports are supported.');
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^(utm_|gclid$|fbclid$)/i.test(key)) url.searchParams.delete(key);
    url.searchParams.sort();
    return url.href;
}
function validateSchedule(value) {
    if (value?.kind === 'interval') {
        if (!Number.isInteger(value.minutes) || value.minutes < LIMITS.minMinutes || value.minutes > 525600)
            throw invalid(`Interval must be ${LIMITS.minMinutes}–525600 minutes.`);
        return { kind: 'interval', minutes: value.minutes };
    }
    if (value?.kind !== 'daily' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time || '')) throw invalid('Choose an interval or a daily HH:MM time.');
    try { new Intl.DateTimeFormat('en', { timeZone: value.timezone }).format(); }
    catch { throw invalid('Enter a valid IANA timezone, for example Europe/Helsinki.'); }
    return { kind: 'daily', time: value.time, timezone: text(value.timezone, 'a timezone', 80) };
}
function validateDefinition(value) {
    if (!value || typeof value !== 'object') throw invalid('A task definition is required.');
    if (!Array.isArray(value.sources) || !value.sources.length || value.sources.length > LIMITS.pages) throw invalid('Choose 1–3 public source URLs.');
    const sources = value.sources.map(source => {
        const url = canonicalUrl(source?.url), parsed = new URL(url);
        const pathPrefix = source.pathPrefix == null ? parsed.pathname : text(source.pathPrefix, 'an allowed path', 1024);
        if (!pathPrefix.startsWith('/') || pathPrefix.includes('?') || pathPrefix.includes('#') ||
            !(parsed.pathname === pathPrefix || pathPrefix.endsWith('/') && parsed.pathname.startsWith(pathPrefix)))
            throw invalid('The approved path must contain the source path; end it with / to allow descendants.');
        return { url, pathPrefix };
    });
    const notify = value.notify || {};
    if (!['new', 'new_or_changed'].includes(notify.mode || 'new_or_changed')) throw invalid('Choose new items or new and changed items.');
    if (notify.initial !== undefined && typeof notify.initial !== 'boolean') throw invalid('Initial notification must be on or off.');
    return { name: text(value.name, 'a task name', 100), purpose: text(value.purpose, 'the purpose and matching conditions', 2000),
        sources, schedule: validateSchedule(value.schedule), notify: { mode: notify.mode || 'new_or_changed', initial: notify.initial !== false } };
}
function inScope(value, sources) {
    try {
        const url = new URL(canonicalUrl(value));
        return sources.some(source => {
            const root = new URL(source.url);
            return root.origin === url.origin && (url.pathname === source.pathPrefix || source.pathPrefix.endsWith('/') && url.pathname.startsWith(source.pathPrefix));
        });
    } catch { return false; }
}
function hash(value) { return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex'); }

// Resolve daily wall time with Intl only. Scanning real instants handles DST
// gaps (first valid minute afterward) and folds (first occurrence, once/day).
function nextDue(schedule, after, previous = 0) {
    if (schedule.kind === 'interval') {
        const step = schedule.minutes * 60000;
        return previous > 0 ? previous + Math.max(1, Math.floor((after - previous) / step) + 1) * step : after + step;
    }
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const parts = at => Object.fromEntries(fmt.formatToParts(at).map(part => [part.type, part.value]));
    const today = parts(after), day = p => `${p.year}-${p.month}-${p.day}`;
    const todayKey = day(today), target = schedule.time,
        missed = `${today.hour}:${today.minute}` >= target || previous > 0 && day(parts(previous)) === todayKey;
    let firstTargetDay = null;
    // At most two local days; daily scheduling is computed only on create/run,
    // never on a per-frame/native tick or heartbeat for every saved task.
    for (let at = Math.floor(after / 60000) * 60000 + 60000; at <= after + 50 * 3600000; at += 60000) {
        const p = parts(at), date = day(p);
        if (missed && date === todayKey) continue;
        if (firstTargetDay == null) firstTargetDay = date;
        if (date === firstTargetDay && `${p.hour}:${p.minute}` >= target) return at;
    }
    throw invalid('Could not resolve the next daily check. Check the timezone.');
}
module.exports = { LIMITS, invalid, validateDefinition, validateSchedule, canonicalUrl, inScope, nextDue, hash };
