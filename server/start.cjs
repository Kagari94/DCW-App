// Keep this bootstrap dependency-free so missing backend packages are logged
// before Express, SQLite or optional AI services can load.
const logs = require('./lib/diagnostic-logs.cjs');
const index = process.argv.indexOf('--port');
if (index >= 0) {
    const port = Number(process.argv[index + 1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid backend port.');
    process.env.PORT = String(port);
}
logs.captureBackend();
require('./index.js');
