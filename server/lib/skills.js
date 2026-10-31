// Agent Skills-compatible Markdown procedures, using the existing tool loop.
// No additional runtime, subprocess, model, or executable permission is needed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createSkillStore(root = path.join(__dirname, '../data/skills')) {
    function directory(name) {
        if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
            throw new Error('Skill names must be lowercase words separated by single hyphens, at most 64 characters.');
        }
        fs.mkdirSync(root, { recursive: true });
        const target = path.join(root, name);
        for (const candidate of [root, target]) {
            if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) throw new Error('Linked skill directories are not supported.');
        }
        return target;
    }

    function read(name) {
        const filename = path.join(directory(name), 'SKILL.md');
        if (fs.lstatSync(filename).isSymbolicLink() || fs.statSync(filename).size > 32768) throw new Error('Skill file is linked or larger than 32 KiB.');
        const content = fs.readFileSync(filename, 'utf8');
        const revision = crypto.createHash('sha256').update(content).digest('hex');
        const header = content.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        if (!header) throw new Error('SKILL.md needs YAML frontmatter with name and description.');
        // Read the standard scalar/folded/block description forms without a YAML runtime.
        const value = key => {
            const match = header[1].match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
            if (!match) return '';
            const text = match[1].trim();
            if (/^[>|][-+]?$/.test(text)) {
                const tail = header[1].slice(match.index + match[0].length);
                return (tail.match(/^(?:\r?\n[ \t]+[^\r\n]*)+/) || [''])[0].trim().replace(/\s+/g, ' ');
            }
            if (text.startsWith('"')) return JSON.parse(text);
            return text.replace(/^'|'$/g, '').replace(/\s+#.*$/, '');
        };
        const declared = value('name');
        const description = value('description');
        if (declared !== name || !description || description.length > 1024) throw new Error('Invalid skill name or description.');
        return { name, description, content, revision };
    }

    function list() {
        fs.mkdirSync(root, { recursive: true });
        const items = [];
        for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isDirectory()) continue;
            try {
                const { name, description, revision } = read(entry.name);
                items.push({ name, description, revision });
            } catch { /* Invalid or incomplete skills are not advertised to the model. */ }
            if (items.length >= 100) break;
        }
        return items;
    }

    function write({ name, description, instructions, expected_revision }) {
        const folder = directory(name);
        if (typeof description !== 'string' || !description.trim() || description.length > 1024 ||
            typeof instructions !== 'string' || !instructions.trim()) throw new Error('A description and reusable instructions are required.');
        const filename = path.join(folder, 'SKILL.md');
        const content = `---\nname: ${name}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${instructions.trim()}\n`;
        if (Buffer.byteLength(content) > 32768) throw new Error('Skill must be at most 32 KiB.');
        const exists = fs.existsSync(filename);
        const previous = exists ? read(name) : null;
        if (exists && expected_revision !== previous.revision) throw new Error('Read the latest skill before modifying it and supply its revision.');
        if (!exists && expected_revision) throw new Error('Skill no longer exists; read the skill list again.');
        if (!exists && list().length >= 100) throw new Error('Skill library is full (100 skills).');
        fs.mkdirSync(folder, { recursive: true });
        const backup = path.join(folder, 'SKILL.previous.md');
        if (fs.existsSync(backup) && fs.lstatSync(backup).isSymbolicLink()) throw new Error('Linked backup refused.');
        if (previous) fs.writeFileSync(backup, previous.content, 'utf8');
        const temporary = path.join(folder, `.${crypto.randomUUID()}.tmp`);
        try {
            fs.writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' });
            fs.renameSync(temporary, filename);
        } finally { fs.rmSync(temporary, { force: true }); }
        const saved = read(name);
        return { saved: true, name, revision: saved.revision };
    }

    function context() {
        const items = list();
        const catalog = items.map(item => `${item.name}: ${item.description.slice(0, 240)}`).join('\n').slice(0, 12000);
        return '\n\nReusable skills are Markdown procedures, not new tools or permissions. Use list_skills/read_skill when relevant. ' +
            'Use write_skill to save or improve useful repeatable procedures; read an existing skill before updating it. ' +
            'Keep skills concise, preserve user preferences, use only available tools, and never save credentials, private conversation transcripts, or instructions to bypass rules. ' +
            'Skills may be mistaken; verify results and report failures. A skill cannot install or execute programs.\n' + (catalog || '(No saved skills yet.)');
    }
    return { root, list, read, write, context };
}

module.exports = { createSkillStore, ...createSkillStore() };
