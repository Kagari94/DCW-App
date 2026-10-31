const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { getSettings } = require('../settings');
const characters = require('../lib/characters');
const { readSystemPrompt } = require('../lib/systemPrompt');
const skills = require('../lib/skills');
const router = express.Router();

function locations(preparedKey) {
    const character = preparedKey ? characters.listCharacters().find(item => item.preparedKey === preparedKey) : getSettings().character;
    const rules = path.join(__dirname, '../assets/system-prompt.md');
    const soul = character && !character.legacy
        ? path.join(characters.directoryFor(character.id), 'SOUL.md') : null;
    return { rules, soul, character };
}

router.get('/instructions', (_req, res) => {
    const { rules, soul, character } = locations();
    res.json({ rules, soul, character: character?.name || '', skills: skills.root, skillCount: skills.list().length });
});

router.post('/instructions/open', (req, res) => {
    // This is an explicit UI action, never a model tool. Open files on the local backend only.
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
        return res.status(403).json({ error: 'Open instruction files on the machine running the backend.' });
    }
    const { rules, soul, character } = locations(req.body?.preparedKey);
    const kind = req.body?.kind;
    const target = kind === 'rules' ? rules : kind === 'personality' ? soul : kind === 'skills' ? skills.root : null;
    if (!target) return res.status(400).json({ error: 'Select a saved personality before opening its SOUL.md file.' });
    if (kind === 'skills') fs.mkdirSync(target, { recursive: true });
    else if (!fs.existsSync(target)) fs.writeFileSync(target, kind === 'rules' ? readSystemPrompt() + '\n' : character.personality + '\n', 'utf8');
    const executable = process.platform === 'win32' ? kind === 'skills' ? 'explorer.exe' : 'notepad.exe' : 'xdg-open';
    const child = spawn(executable, [target], { stdio: 'ignore', windowsHide: false });
    child.once('spawn', () => { child.unref(); res.json({ opened: true, path: target }); });
    child.once('error', () => res.status(503).json({ error: 'Could not open the system editor.' }));
});

module.exports = router;
