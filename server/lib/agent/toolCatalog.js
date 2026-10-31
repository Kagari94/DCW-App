const CORE = new Set(['write_workspace_file', 'read_workspace_file', 'list_workspace_files', 'publish_file',
    'search_tools', 'set_working_context', 'get_console_environment']);
const searchDefinition = { type: 'function', function: {
    name: 'search_tools',
    description: 'Find and load tools by task, capability or exact tool name. Call before using a tool that is not currently listed. Discovery does not grant permissions.',
    parameters: { type: 'object', properties: {
        query: { type: 'string', minLength: 1, maxLength: 240 },
    }, required: ['query'], additionalProperties: false },
} };
const tokens = text => [...new Set(String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2))];

// The full registry stays in the runtime for validation and warm reuse. Only
// provider-visible schemas change; SMALL_CATALOG and INITIAL_MATCHES tune cost.
function createToolCatalog(definitions, request = '') {
    const SMALL_CATALOG = 12, INITIAL_MATCHES = 4;
    const registry = new Map(definitions.map(item => [item.function.name, item]));
    if (registry.has('search_tools')) throw new Error('Reserved agent tool name: search_tools');
    registry.set('search_tools', searchDefinition);
    const active = new Set([...registry.keys()].filter(name => CORE.has(name)));
    function ranked(query) {
        const words = tokens(query);
        return [...registry.values()].filter(item => item.function.name !== 'search_tools').map(item => {
            const name = item.function.name.toLowerCase();
            const description = String(item.function.description || '').toLowerCase();
            const score = (name === query.toLowerCase().trim() ? 100 : 0) +
                words.reduce((sum, word) => sum + (name.includes(word) ? 5 : 0) + (description.includes(word) ? 1 : 0), 0);
            return { item, score };
        }).filter(row => row.score > 0).sort((a, b) => b.score - a.score || a.item.function.name.localeCompare(b.item.function.name));
    }
    if (definitions.length <= SMALL_CATALOG) for (const name of registry.keys()) active.add(name);
    else for (const { item } of ranked(request).filter(row => !CORE.has(row.item.function.name)).slice(0, INITIAL_MATCHES)) active.add(item.function.name);
    return {
        definitions: [...registry.values()],
        visible: () => [...registry.values()].filter(item => active.has(item.function.name)),
        activate: name => { if (registry.has(name)) active.add(name); },
        has: name => active.has(name),
        search({ query }) {
            if (typeof query !== 'string' || !query.trim() || query.length > 240) throw new Error('Use a tool-search query of 1–240 characters.');
            const matches = ranked(query).slice(0, 8).map(({ item }) => {
                active.add(item.function.name);
                return { name: item.function.name, description: item.function.description };
            });
            return { tools: matches, note: matches.length ? 'These original tool schemas are available on the next request. Existing permissions still apply.' :
                'No match. Try a capability or one of these tool names.',
                ...(!matches.length ? { available_names: [...registry.keys()].slice(0, 120) } : {}) };
        },
    };
}
module.exports = { createToolCatalog };
