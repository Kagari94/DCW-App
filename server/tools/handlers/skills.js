const skills = require('../../lib/skills');
const definition = (name, description, properties = {}, required = []) => ({ type: 'function', function: {
    name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
} });
module.exports = {
    source: 'Skills',
    definitions: [
        definition('list_skills', 'List saved reusable procedures. Read the matching skill before using or updating it.'),
        definition('read_skill', 'Read a saved SKILL.md procedure and its revision.', { name: { type: 'string' } }, ['name']),
        definition('write_skill', 'Create or update a concise reusable procedure using existing tools. Never store credentials. Updating requires the revision returned by read_skill.', {
            name: { type: 'string' }, description: { type: 'string' }, instructions: { type: 'string' }, expected_revision: { type: 'string' },
        }, ['name', 'description', 'instructions']),
    ],
    handlers: {
        list_skills: () => ({ skills: skills.list() }),
        read_skill: ({ name }) => skills.read(name),
        write_skill: args => skills.write(args),
    },
};
