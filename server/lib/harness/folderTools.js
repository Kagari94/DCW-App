const tool = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
const definitions = [
    tool('propose_folder_preparation', 'Propose one explicitly configured extra writable folder for direct native user review when WRITE_OWNER is missing. This changes no permission and cannot approve itself. User sees exact account/right/inheritance/Undo; console allowances do not approve it. Do not poll or repeat while awaiting review.', { path: { type: 'string' }, reason: { type: 'string', maxLength: 1000 } }, ['path', 'reason']),
    tool('get_folder_preparation', 'Read requested folder preparation, restricted verification and Undo status. This cannot grant rights or start preparation.', { id: { type: 'string' } }),
    tool('cancel_folder_preparation', 'Cancel a pending folder review or request safe cancellation. Does not force-stop Windows propagation or remove an already completed setup.', { id: { type: 'string' } }, ['id']),
];
function handlers(service) { return { propose_folder_preparation: (args, config) => service.propose(args, config), get_folder_preparation: ({ id }) => id ? service.detail(id) : service.snapshot(), cancel_folder_preparation: ({ id }) => service.cancel(id) }; }
module.exports = { definitions, handlers };
