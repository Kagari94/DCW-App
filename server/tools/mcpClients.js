// ============================================
// server/tools/mcpClients.js — connects to configured external MCP servers
// ============================================
// NOTE: @modelcontextprotocol/sdk ships as an ESM-only package, but this
// file (like the rest of your server) is CommonJS. A top-level `require()`
// of an ESM-only package throws — so the SDK is loaded with a dynamic
// `import()` instead, which works fine from CommonJS since it just returns
// a promise regardless of which module system is calling it.
const { mcpServers } = require('./mcpServers.config.js');
const ownership = require('../lib/serverOwnership');
const diagnosticLogs = require('../lib/diagnostic-logs.cjs');
const { StringDecoder } = require('node:string_decoder');
const clients = new Set();
let closing = false;
async function closeMcpTools() {
    closing = true;
    const results = await Promise.allSettled([...clients].map(async row => {
        try { await row.client.close(); } finally { await row.transport.close();row.diagnostic?.close();clients.delete(row); }
    }));
    const failed = results.find(row => row.status === 'rejected');if (failed) throw failed.reason;
}

// Connects to every server listed in mcpServers.config.js and returns
// { definitions, handlers, summaries }:
// - definitions/handlers are merged into tools/index.js the same as local tools
// - summaries is display-only metadata (name/description/source) for the
//   client's tools dropdown — kept separate from `definitions` so nothing
//   extra ever gets sent to the model in the `tools` field.
async function loadMcpTools(reservedNames = []) {
    const names = new Set(reservedNames);
    const definitions = [];
    const handlers = Object.create(null);
    const summaries = [];

    if (mcpServers.length === 0) {
        return { definitions, handlers, summaries };
    }

    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');

    for (const server of mcpServers) {
        if (closing) break;
        let row;
        try {
            const transport = server.url
                ? new SSEClientTransport(new URL(server.url), { requestInit: { headers: server.headers } })
                : new StdioClientTransport({ command: server.command, args: server.args ?? [], stderr: 'pipe' });

            const client = new Client({ name: 'companion-app', version: '1.0.0' });
            row = { client, transport };clients.add(row);
            if (transport.stderr) {
                row.diagnostic = diagnosticLogs.getLogs().open('Backend', 'mcp-' + String(server.name || 'server').replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 50));
                const decoder = new StringDecoder('utf8');
                transport.stderr.on('data', bytes => row.diagnostic.write(decoder.write(bytes)));
                transport.stderr.on('end', () => { row.diagnostic.write(decoder.end());row.diagnostic.close(); });
            }
            const connecting = client.connect(transport);
            connecting.catch(() => {});
            if (transport.pid) await ownership.trackChild({ pid: transport.pid });
            await connecting;
            if (closing) throw Error('Server is stopping.');
            if (transport.pid) await ownership.trackChild({ pid: transport.pid });

            const { tools } = await client.listTools();
            for (const tool of tools) {
                if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || names.has(tool.name)) {
                    console.warn('Skipped a malformed or duplicate MCP tool from', server.name);
                    continue;
                }
                names.add(tool.name);
                definitions.push({
                    type: 'function',
                    function: {
                        name: tool.name,
                        description: tool.description,
                        parameters: tool.inputSchema,
                    },
                });
                // Handler just forwards the call to the MCP server and hands back its
                // result — the round-trip loop treats this identically to a local function
                handlers[tool.name] = (args, config = {}) => client.callTool({ name: tool.name, arguments: args }, undefined,
                    { signal: config.signal, timeout: 60000 });
                summaries.push({ name: tool.name, description: tool.description, source: server.name });
            }

            console.log(`✅ Connected MCP server "${server.name}" — ${tools.length} tool(s)`);
        } catch (err) {
            if (row) {
                // A failed handshake may already have launched a worker.
                const roots = ownership.current()?.children.filter(record => record.pid === row.transport.pid) || [];
                const records = roots.length ? await ownership.processes('Collect', { records: roots }).then(result => result.records).catch(() => roots) : [];
                await row.client.close().catch(() => {});await row.transport.close().catch(() => {});clients.delete(row);
                row.diagnostic?.close();
                if (records.length) await ownership.processes('Stop', { records }).catch(() => {});
            }
            console.error(`❌ Failed to connect MCP server "${server.name}":`, err.message);
            // Deliberately non-fatal — one broken/offline MCP server shouldn't take down
            // the rest of the tool registry (including your local Pi tools)
        }
    }

    return { definitions, handlers, summaries };
}

module.exports = { loadMcpTools, closeMcpTools };
