const cheerio = require('cheerio');
const { fetchPublicPage, assertUrlShape } = require('../../tools/handlers/web');

const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
// Keep article context bounded and fetch it only for an explanation, not every
// quote poll. The shared downloader enforces public IPs and redirect limits.
const LIMITS = { pages: 3, chars: 4000, entries: 48, ttlMs: 30 * 60000, timeoutMs: 12000 };
function extractArticle(html, suppliedTitle = '') {
    const $ = cheerio.load(String(html));
    const bodies = [];
    function visit(value) {
        if (!value || typeof value !== 'object') return;
        if (typeof value.articleBody === 'string') bodies.push(value.articleBody);
        if (Array.isArray(value)) value.forEach(visit);
        else for (const key of ['@graph', 'mainEntity']) visit(value[key]);
    }
    $('script[type="application/ld+json"]').each((_i, node) => { try { visit(JSON.parse($(node).text())); } catch { /* Optional publisher metadata. */ } });
    const title = normalize($('meta[property="og:title"]').attr('content') || $('h1').first().text() || $('title').first().text() || suppliedTitle).slice(0, 250);
    $('script,style,nav,footer,header,aside,noscript,svg,iframe,form,[role="navigation"]').remove();
    $('article,[itemprop="articleBody"],main').each((_i, node) => bodies.push($(node).text()));
    if (!bodies.length) bodies.push($('p').map((_i, node) => $(node).text()).get().join(' '));
    const text = bodies.map(normalize).sort((a, b) => b.length - a.length)[0] || '';
    const blocked = /captcha|verify you are human|access denied|checking your browser|enable javascript to continue/i.test(text.slice(0, 800));
    const short = text.length < 240 || text.split(/\s+/).length < 35 && (text.match(/[\u3040-\u30ff\u3400-\u9fff]/g) || []).length < 100;
    const paywall = /subscribe to (?:continue|read)|sign in to (?:continue|read)|already a subscriber|subscription required/i.test(text);
    if (blocked || short) return { title, content: '', readStatus: 'headline_only', readReason: blocked ? 'Publisher access check blocked article text.' : 'No usable article body was returned.' };
    return { title, content: text.slice(0, LIMITS.chars), readStatus: paywall || text.length > LIMITS.chars ? 'partial' : 'read',
        readReason: paywall ? 'Only publicly accessible text was read; subscription material may be missing.' : text.length > LIMITS.chars ? 'Article excerpt limited to 4000 characters.' : 'Public article text retrieved.' };
}
function createArticleReader({ fetchPage = fetchPublicPage, now = Date.now } = {}) {
    const cache = new Map();
    async function read(article, signal) {
        const failed = reason => ({ ...article, content: '', readStatus: 'headline_only', readReason: reason });
        try { assertUrlShape(article.url); } catch { return failed('Invalid or non-public article address.'); }
        const saved = cache.get(article.url);
        if (saved && now() - saved.at < LIMITS.ttlMs) return { ...article, ...saved.page };
        try {
            const own = AbortSignal.timeout(LIMITS.timeoutMs), combined = signal ? AbortSignal.any([signal, own]) : own;
            const response = await fetchPage(article.url, { signal: combined });
            signal?.throwIfAborted();
            const contentType = response.headers?.['content-type'] || '';
            const page = contentType && !/html|text|json/i.test(contentType) ? { content: '', readStatus: 'headline_only', readReason: 'Source did not return readable article text.' } : extractArticle(response.data, article.title);
            page.finalUrl = response.finalUrl || article.url;
            if (cache.size >= LIMITS.entries) cache.delete(cache.keys().next().value);
            cache.set(article.url, { at: now(), page });
            return { ...article, ...page, title: page.title || article.title || 'Untitled source' };
        } catch (error) {
            signal?.throwIfAborted();
            const status = error.response?.status;
            return failed(status ? `Publisher returned HTTP ${status}; article text was not read.` : 'Article text could not be retrieved (network/timeout/access failure).');
        }
    }
    return async (articles, signal) => {
        const results = [];
        for (const article of articles.slice(0, LIMITS.pages)) { signal?.throwIfAborted();results.push(await read(article, signal)); }
        return results;
    };
}
module.exports = { createArticleReader, extractArticle, LIMITS };
