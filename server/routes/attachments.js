// ============================================
// server/routes/attachments.js — upload + serve attachments, per-conversation
// Files live on the SERVER machine (server/data/attachments/<conversationId>/),
// never on whatever device the browser is running on — same as chat/TTS/VRM.
// Conversation history only ever stores the returned path/filename metadata.
// ============================================
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { validateConversationId } = require('../conversations');
const { ATTACHMENTS_ROOT, ALLOWED_EXTENSIONS, MAX_ATTACHMENT_BYTES, resolveAttachment } = require('../lib/chatAttachments');
const router = express.Router();
router.param('conversationId', (req, res, next, id) => {
    try { validateConversationId(id); next(); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const conversationId = req.params.conversationId;
        const dir = path.join(ATTACHMENTS_ROOT, conversationId);
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
    },
    filename: (req, file, cb) => {
        // Prefix with a uuid so two uploads of "photo.png" in the same
        // conversation never collide.
        cb(null, `${crypto.randomUUID()}-${file.originalname}`);
    },
});

const upload = multer({
    storage,
    limits: { fileSize: MAX_ATTACHMENT_BYTES }, // 20MB per file — bump if needed
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {
            return cb(new Error(`Unsupported file type: ${ext}`));
        }
        cb(null, true);
    },
});

router.post('/conversations/:conversationId/attachments', (req, res) => {
    upload.single('file')(req, res, (err) => {
        if (err) return res.status(400).json({ error: err.message });
        if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

        res.json({
            filename: req.file.originalname,
            storedFilename: req.file.filename,
            path: req.file.path,
            size: req.file.size,
        });
    });
});

router.get('/conversations/:conversationId/attachments/:storedFilename', async (req, res) => {
    try {
        const attachment = await resolveAttachment(req.params.conversationId, req.params.storedFilename);
        res.sendFile(attachment.path);
    } catch (error) {
        res.status(404).json({ error: error.message });
    }
});

module.exports = router;