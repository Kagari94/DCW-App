const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

// Create the complete JSON beside its destination before publishing it.
// Exclusive publication preserves an existing auth credential on a start race.
function writeJsonAtomic(file, value, { exclusive = false } = {}) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { flag: 'wx' });
        if (exclusive) fs.linkSync(temporary, file);
        else fs.renameSync(temporary, file);
    } finally {
        try { fs.rmSync(temporary, { force: true }); }
        catch (error) { console.warn('Could not clean up a temporary settings file:', error.code || error.name); }
    }
}

module.exports = { writeJsonAtomic };
