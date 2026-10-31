const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateConversationId } = require('../../conversations');

const TEXT = new Set(['.html', '.css', '.js', '.jsx', '.ts', '.tsx', '.json', '.md', '.txt', '.csv', '.py', '.ps1', '.sh', '.svg']);
const OUTPUT = new Set([...TEXT, '.pdf', '.docx', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.zip']);
const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

function resolveFile(workspace, relative) {
    if (typeof relative !== 'string' || !relative || relative.length > 240 ||
        /[\x00-\x1f<>:"|?*]/.test(relative) || path.isAbsolute(relative)) throw new Error('Use a relative workspace filename.');
    const parts = relative.replaceAll('\\', '/').split('/');
    if (parts.some(part => !part || part.startsWith('.') || /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part))) throw new Error('Invalid workspace filename.');
    const root = fs.realpathSync(workspace);
    const file = path.resolve(root, ...parts);
    if (!file.startsWith(root + path.sep)) throw new Error('File is outside the workspace.');
    let current = root;
    for (const part of parts) {
        current = path.join(current, part);
        if (!fs.existsSync(current)) continue;
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1))
            throw new Error('Linked workspace files cannot be read, replaced or published.');
    }
    return file;
}

function workspaceDefinitions() {
    return [
        ['write_workspace_file', 'Create a real downloadable text/code file, including HTML. Use this instead of pasting file contents into chat. To revise an existing file, read it first and pass its exact revision.',
            { filename: { type: 'string' }, content: { type: 'string' }, expected_revision: { type: 'string' } }, ['filename', 'content']],
        ['read_workspace_file', 'Read a text/code file from this conversation workspace before modifying it. Returns a revision for safe replacement.',
            { filename: { type: 'string' } }, ['filename']],
        ['list_workspace_files', 'List files already created in this conversation workspace.', {}, []],
        ['publish_file', 'Attach an existing workspace file created by console tools to the chat reply. Returns a downloadable file attachment.',
            { filename: { type: 'string' } }, ['filename']],
    ].map(([name, description, properties, required]) => ({ type: 'function', function: {
        name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
    } }));
}

function createWorkspaceTools({ workspace, conversationId, generatedRoot = path.resolve(__dirname, '../../data/generated') }) {
    validateConversationId(conversationId);
    const exported = new Map();
    const definitions = workspaceDefinitions();

    function publish({ filename }) {
        const source = resolveFile(workspace, filename);
        if (!OUTPUT.has(path.extname(source).toLowerCase())) throw new Error('This file type cannot be attached.');
        const fd = fs.openSync(source, 'r');
        let data;
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > 20 * 1024 * 1024) throw new Error('Attach a regular file smaller than 20 MB.');
            // Recheck the opened file identity, not just a potentially replaced path.
            const current = fs.lstatSync(source);
            if (current.isSymbolicLink() || current.ino !== stat.ino || current.dev !== stat.dev) throw new Error('File changed while publishing.');
            data = fs.readFileSync(fd);
        } finally { fs.closeSync(fd); }
        const identity = filename + ':' + hash(data);
        if (exported.has(identity)) {
            const generatedFile = exported.get(identity);
            if (hash(fs.readFileSync(path.join(generatedRoot, conversationId, generatedFile.storedFilename))) !== hash(data))
                throw new Error('Previously published attachment changed; outcome is not verified.');
            return { ok: true, generatedFile, verification: { status: 'verified', scope: 'attachment bytes match workspace file', sha256: hash(data) } };
        }
        if (exported.size >= 16) throw new Error('At most 16 files can be attached per reply.');
        const directory = path.join(generatedRoot, conversationId);
        fs.mkdirSync(directory, { recursive: true });
        const storedFilename = crypto.randomUUID() + '-' + path.basename(source);
        fs.writeFileSync(path.join(directory, storedFilename), data, { flag: 'wx' });
        // Verify the actual exported bytes, not merely writeFile's return value.
        // This proves publication integrity, not that generated code works.
        if (hash(fs.readFileSync(path.join(directory, storedFilename))) !== hash(data))
            throw new Error('Published attachment readback failed.');
        const generatedFile = { filename: path.basename(source), storedFilename, size: data.length,
            format: path.extname(source).slice(1) };
        exported.set(identity, generatedFile);
        return { ok: true, generatedFile, verification: { status: 'verified', scope: 'attachment bytes match workspace file', sha256: hash(data) } };
    }

    const handlers = {
        publish_file: publish,
        write_workspace_file({ filename, content, expected_revision }) {
            const file = resolveFile(workspace, filename);
            if (!TEXT.has(path.extname(file).toLowerCase()) || typeof content !== 'string' || Buffer.byteLength(content) > 1024 * 1024)
                throw new Error('Use a supported text/code extension and at most 1 MiB of content.');
            if (fs.existsSync(file) && hash(fs.readFileSync(file)) !== expected_revision)
                throw new Error('Read the current file first and pass its exact expected_revision before replacing it.');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const temporary = file + '.' + crypto.randomUUID() + '.tmp';
            try { fs.writeFileSync(temporary, content, { flag: 'wx' }); fs.renameSync(temporary, file); }
            finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
            const revision = hash(Buffer.from(content));
            if (hash(fs.readFileSync(resolveFile(workspace, filename))) !== revision)
                throw new Error('Workspace file readback did not match the requested content.');
            return { ...publish({ filename }), revision,
                verification: { status: 'verified', scope: 'workspace and attachment bytes match requested content', sha256: revision } };
        },
        read_workspace_file({ filename }) {
            const file = resolveFile(workspace, filename);
            if (!TEXT.has(path.extname(file).toLowerCase()) || fs.statSync(file).size > 1024 * 1024)
                throw new Error('Read a supported text file smaller than 1 MiB.');
            const data = fs.readFileSync(file);
            return { filename, content: data.toString('utf8'), revision: hash(data) };
        },
        list_workspace_files() {
            const files = [];
            let visited = 0;
            function visit(directory, prefix = '', depth = 0) {
                if (depth > 8 || visited > 2048) return;
                for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
                    if (++visited > 2048) break;
                    if (files.length >= 200 || entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
                    const relative = prefix + entry.name;
                    if (entry.isDirectory()) visit(path.join(directory, entry.name), relative + '/', depth + 1);
                    else if (entry.isFile()) files.push(relative);
                }
            }
            visit(workspace);
            return { files };
        },
    };
    return { definitions, handlers, generatedFiles: () => [...exported.values()] };
}

module.exports = { createWorkspaceTools, resolveFile, workspaceDefinitions };
