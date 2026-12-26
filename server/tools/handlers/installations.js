const tool = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } });
const definitions = [tool('propose_software_install', 'Prepare one requested Windows installation for direct user review. First check installed software and prefer a user install. Stage an official MSI or supported EXE locally using existing permitted tools, then give its absolute path. No arbitrary arguments/admin shell. Source/publisher/hash and exact recipe are shown to the user; this tool CANNOT approve, elevate or install. Do not poll/repeat while waiting for the user.', {
    path: { type: 'string', description: 'Existing local-drive MSI/EXE, maximum 2 GiB; no network shares.' },
    recipe: { type: 'string', enum: ['msi', 'vcredist'] }, scope: { type: 'string', enum: ['user', 'machine'] },
    reason: { type: 'string', maxLength: 1000, description: 'Why needed, why user-only installation is insufficient when requesting machine scope. After rejection/expiry do not prepare it again unless the user explicitly asks to retry.' },
    sourceUrl: { type: 'string', description: 'Original HTTPS vendor download URL if known. This is labelled as reported provenance, not verified by the file.' }
}, ['path', 'recipe', 'scope', 'reason']), tool('get_software_install', 'Read installation status, actual outcome/version evidence and errors. Omit id to list recent requests. Never interpret an approval or exit code alone as installed.', { id: { type: 'string' } }),
tool('cancel_software_install', 'Revoke a pending installation or request safe cancellation of a running one. Does not uninstall or force-kill vendor installers.', { id: { type: 'string' } }, ['id'])];
function createInstallTools(getService = require('../../lib/installations').getInstallService) {
    return { definitions, source: 'Windows installations', handlers: {
        propose_software_install: (args, config) => getService().propose(args, config),
        get_software_install: ({ id }) => id ? getService().detail(id) : getService().snapshot(),
        cancel_software_install: ({ id }) => getService().cancel(id)
    } };
}
module.exports = { ...createInstallTools(), createInstallTools };
