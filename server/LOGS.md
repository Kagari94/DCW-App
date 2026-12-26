# Desktop Companion logs

Default: %LOCALAPPDATA%/DesktopCompanion/Logs, with App, Backend, Voice, Harness,
Imports, Installations and Environment subfolders. App Settings > Debug opens it
without a server connection. See the matching project's
Tools/Companion/UNIFIED_LOGS.md for root overrides, retention and code ownership.

Start with npm start (server/start.cjs). The bootstrap captures module-load errors
before index.js starts. Native startup records its selected Node and a direct
bootstrap log path; Environment records the Node executable/version actually
running the backend. FNM can initialize a different Node in a terminal.

Logs rotate; completed files expire after seven days / 100 MiB combined. Active
files are protected. Existing job checkpoints, SDK state, installer journals and
voice model caches stay authoritative in their original locations. No upload or
new logging service is added. Review private snippets before sharing logs.

Already-loaded Pocket TTS stays running; its recent legacy output is adopted.
Its next normal requested launch writes rotating logs from the same Python
process, independently of the backend lifetime. No voice/model download is needed
for logging. This does not by itself diagnose the other PC's voice startup error.

Missing serverOwnership: server/lib/serverOwnership.js is source code, not an npm
package. It must sit beside serverProcesses.ps1. npm install cannot replace a
missing application module. Copy the complete Backend source overlay into the
folder containing package.json; preserve server/data and installed dependencies.
Do not move only control-cli.js, index.js or individual Harness modules.

The unified-logs ZIP includes all backend application source plus the required
helper scripts, prompt asset and installer executable. It excludes personal
data, certificates, models, logs and node_modules. The package checks each local
literal JS dependency and payload hashes before publication. For existing
installations no dependency upgrade is added by logging. A new installation
still needs the root dependencies and optional pinned Harness dependencies.

v1.0.1 preserves original Windows grant errors and isolates unavailable extra
folders from later fresh console capabilities. Harness logs include blocked paths
and cleanup details. See harness-runtime/ACL_RECOVERY.md; get_console_environment
can inspect account/owner/narrow rights without a working restricted shell.
