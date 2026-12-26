const fs = require('node:fs/promises');
const path = require('node:path');
const { validateConversationId } = require('../conversations');

const ATTACHMENTS_ROOT = path.join(__dirname, '../data/attachments');
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.docx',
    '.txt', '.md', '.js', '.jsx', '.ts', '.tsx', '.py', '.json', '.css', '.html', '.csv', '.log',
]);
const UPLOAD_PREFIX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-/i;
const invalid = () => Object.assign(new Error('Attachment is unavailable in this conversation.'), { status: 400 });

// A stored name identifies an upload within a conversation. Resolve its real
// location before each use so stale metadata or a moved library cannot point
// model requests at arbitrary server files.
async function resolveAttachment(conversationId, storedFilename, root = ATTACHMENTS_ROOT) {
    validateConversationId(conversationId);
    if (typeof storedFilename !== 'string' || !storedFilename || storedFilename.length > 255 ||
        /[\\/:*?"<>|\u0000-\u001f]/.test(storedFilename) ||
        !ALLOWED_EXTENSIONS.has(path.extname(storedFilename).toLowerCase())) throw invalid();
    try {
        const directory = path.join(await fs.realpath(root), conversationId);
        const file = path.join(directory, storedFilename);
        const [stat, physical] = await Promise.all([fs.lstat(file), fs.realpath(file)]);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
            stat.size > MAX_ATTACHMENT_BYTES || path.relative(file, physical) !== '') throw invalid();
        return { filename: storedFilename.replace(UPLOAD_PREFIX, ''), storedFilename, path: physical, size: stat.size };
    } catch {
        throw invalid();
    }
}

function historicalStoredName(attachment) {
    const oldName = path.basename(typeof attachment?.path === 'string' ? attachment.path : '');
    // Older view_image records saved the display name in storedFilename.
    // Recover the snapshot's name only. Its path is still resolved above.
    if (attachment?.storedFilename === attachment?.filename && UPLOAD_PREFIX.test(oldName) &&
        oldName.replace(UPLOAD_PREFIX, '') === attachment?.filename) return oldName;
    return attachment?.storedFilename;
}

module.exports = { ATTACHMENTS_ROOT, ALLOWED_EXTENSIONS, MAX_ATTACHMENT_BYTES, resolveAttachment, historicalStoredName };
