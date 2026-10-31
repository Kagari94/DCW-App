const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Keep discovery explicit: Unreal diagnostics are manual and may drive a real
// app. npm test runs only automated *.test files at these two known locations.
const root = path.resolve(__dirname, '..');
const files = [];
for (const relative of ['tests', 'tests/client']) {
    const directory = path.join(root, relative);
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isFile() && /\.test\.(cjs|mjs)$/.test(entry.name)) {
            files.push(path.join(directory, entry.name));
        }
    }
}
if (!files.length) {
    console.error('Local tests are not included in this checkout. The tests/ folder is excluded from the public repository.');
    process.exitCode = 1;
} else if (process.argv.includes('--list')) {
    console.log(JSON.stringify(files.map(file => path.relative(root, file).replaceAll('\\', '/')).sort(), null, 2));
} else {
    const child = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files.sort()], {
        cwd: root, stdio: 'inherit', windowsHide: true,
    });
    if (child.error) console.error(child.error.message);
    process.exitCode = child.status ?? 1;
}
