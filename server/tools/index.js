// ============================================
// server/tools/index.js — merges local (Pi) tools with MCP-sourced tools
// ============================================
const pi = require('./handlers/pi.js');
const weather = require('./handlers/weather.js');
const web = require('./handlers/web.js');
const documents = require('./handlers/documents.js');
const filesystem = require('./handlers/filesystem.js');
const screen = require('./handlers/screen.js');
const ankiReview = require('./handlers/ankiReview.js');
const skills = require('./handlers/skills.js');
const outfits = require('./handlers/outfits.js');
const stocks = require('./handlers/stocks.js');
const scheduled = require('./handlers/scheduled.js');
const installations = require('./handlers/installations.js');
const { loadMcpTools } = require('./mcpClients.js');



// Add new local (non-MCP) tool files here — one line, that's the only edit point.
const localToolModules = [pi, weather, web, documents, filesystem, screen, ankiReview, outfits, stocks, skills, scheduled, installations];
let toolDefinitions = [];
let toolHandlers = Object.create(null);
let toolSummaries = [];

// Call this once at server startup, before app.listen — connects to every
// configured MCP server and merges their tools with the local Pi-calling
// ones into a single registry that toolCallLoop.js reads from.
async function initTools() {
    const localDefinitions = localToolModules.flatMap(m => m.definitions);
    const localHandlers = Object.assign({}, ...localToolModules.map(m => m.handlers));
    const localSummaries = localToolModules.flatMap(m =>
        m.definitions.map(d => ({
            name: d.function.name,
            description: d.function.description,
            source: m.source || 'Local (Raspi)',
        }))
    );

    const { definitions: mcpDefinitions, handlers: mcpHandlers, summaries: mcpSummaries } = await loadMcpTools(localDefinitions.map(item => item.function.name));

    toolDefinitions = [...localDefinitions, ...mcpDefinitions];
    toolHandlers = Object.assign(Object.create(null), localHandlers, mcpHandlers);
    toolSummaries = [...localSummaries, ...mcpSummaries];

    const names = toolDefinitions.map(d => d.function.name).join(', ') || '(none)';
    console.log(`🔧 Tool registry ready: ${names}`);
}

function getToolDefinitions(config) {
    return toolDefinitions.filter(item => (!config || config.screenTextProtocol === 1 || item.function.name !== 'read_screen_text') &&
        (!config || config.scheduledChecksProtocol === 1 || !scheduled.definitions.some(definition => definition.function.name === item.function.name)) &&
        (!config || (config.installationProtocol === 1 && config.installationLocal === true) || !installations.definitions.some(definition => definition.function.name === item.function.name)));
}

function getToolHandlers() {
    return toolHandlers;
}

// Display-only metadata for the client's tools dropdown — never sent to the model.
function getToolSummaries() {
    return toolSummaries;
}

module.exports = { initTools, getToolDefinitions, getToolHandlers, getToolSummaries };
