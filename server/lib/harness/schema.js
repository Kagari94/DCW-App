const { createRequire } = require('node:module');
const runtime = createRequire(require('node:path').resolve(__dirname, '../../harness-runtime/package.json'));

// Harness uses a restricted schema dialect. Presentation may be broader, but
// the original schema is sent to the real provider and validated at the parent
// tool boundary. Unsupported constraints are never silently treated as enforced.
function presentation(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
    const result = {};
    for (const key of ['description', 'title', 'default', 'examples'])
        if (Object.hasOwn(schema, key)) result[key] = schema[key];
    if (typeof schema.type === 'string') result.type = schema.type;
    else if (Array.isArray(schema.type)) result.oneOf = schema.type.map(type => ({ type }));
    if (result.type === 'object') {
        if (schema.properties) result.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, presentation(value)]));
        if (schema.required && result.properties) result.required = schema.required.filter(key => Object.hasOwn(result.properties, key));
        if (typeof schema.additionalProperties === 'boolean') result.additionalProperties = schema.additionalProperties;
    } else if (result.type === 'array' && schema.items && !Array.isArray(schema.items)) result.items = presentation(schema.items);
    if (['string', 'number', 'integer', 'boolean', 'null'].includes(result.type)) {
        if (schema.enum?.every(value => value === null || ['string', 'number', 'boolean'].includes(typeof value))) result.enum = schema.enum;
        if (Object.hasOwn(schema, 'const') && (schema.const === null || ['string', 'number', 'boolean'].includes(typeof schema.const))) result.const = schema.const;
    }
    return result;
}

function validators(definitions) {
    const Ajv = runtime('ajv');
    const Ajv2020 = runtime('ajv/dist/2020');
    const standard = new Ajv({ strict: false, allErrors: true, validateFormats: false });
    const modern = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
    const compiled = new Map();
    for (const { function: tool } of definitions) {
        const instance = /2020/.test(tool.parameters.$schema || '') ? modern : standard;
        try { compiled.set(tool.name, instance.compile(tool.parameters)); }
        catch (error) { throw new Error(`Invalid schema for ${tool.name}: ${error.message}`); }
    }
    return (name, args) => {
        const check = compiled.get(name);
        if (!check || !check(args)) throw new Error(`Invalid arguments for ${name}: ` +
            (check?.errors || []).map(error => `${error.instancePath || '/'} ${error.message}`).join('; ').slice(0, 1500));
    };
}

// Keep SDK validation and the plugin guard. Hide escalation options the app
// cannot honor from the model's public shell-tool descriptions.
function consoleTools(tools) {
    return tools.map(tool => {
        if (!['pwsh', 'bash'].includes(tool.function?.name)) return tool;
        const parameters = { ...tool.function.parameters, properties: { ...tool.function.parameters?.properties } };
        delete parameters.properties.sandbox_permissions;delete parameters.properties.justification;
        if (parameters.required) parameters.required = parameters.required.filter(key => !['sandbox_permissions', 'justification'].includes(key));
        return { ...tool, function: { ...tool.function, parameters } };
    });
}
module.exports = { presentation, validators, consoleTools };
