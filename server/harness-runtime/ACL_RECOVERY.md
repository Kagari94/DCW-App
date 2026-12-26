# Windows extra-folder recovery - v1.0.1

Command approval and Windows filesystem permissions are separate. The Harness
needs to provision its restricted write capability before a shell command runs.
Ordinary Modify permission can allow normal user writes while lacking WRITE_OWNER
needed to label a directory. Protected descendants do not necessarily inherit
the capability, even when the root grants correctly.

Previously our adapter could overwrite the original grant error by throwing a
cleanup AggregateError. One bad extra root then broke unrelated shell commands.
The fix retains the root, original Win32 error and nested cleanup details.

If setup fails, that command does not run and is never automatically replayed.
The failed extra folder is marked unavailable for this runtime. A later command
can provision a fresh, narrower capability for the workspace and healthy extra
folders; the failed SID is never reused. A failing primary workspace stays
blocked. Successful grants are cached; failed folders are not retried on every
command. New physical folders or a fresh engine can be checked again. After an
intentional permission repair, restart the backend normally to retry immediately.
The operator's writable-roots.json is not edited/reset.

The model receives requested and effective roots and blocked-path reasons on
subsequent requests. Status is visible in the existing automation/chat progress
and Harness events, with detailed errors under the shared Logs/Harness folder.
get_console_environment returns the same policy state and a fixed read-only host
diagnostic: actual account/SID, root owner, inheritance protection and narrow
READ_CONTROL/WRITE_DAC/WRITE_OWNER access checks. Its optional inspectPath checks
one specific failing descendant inside the configured roots. No recursive scan,
ownership change or ACL repair is performed. A root check cannot certify all
children. The existing workspace write probe creates/removes one private file.

The fixed Windows diagnostic helper uses process-only ExecutionPolicy Bypass,
like the existing server process helpers. It does not change any machine/user
policy or execute model-supplied PowerShell. Unavailable observations remain
reported as errors. It is useful when the restricted shell cannot start.

The model's public pwsh/bash schemas omit unsupported escalation options. SDK
validation and plugin guards still reject attempts to disable confinement.
Controlled administrator installation/UAC is a separate operation.

Cleanup warnings remain visible and do not replace completed command evidence.
Retired capability SIDs are isolated by runtime and physical root-set identity;
unknown cleanup is not treated as a successful repair. No sandbox bypass,
permanent-grant workaround, new dependency/service or research-tree ACL reset.

Code ownership:

- lib/harness/windowsWritableRoots.mjs: provisioning, failed-root cache, fresh
  capability identity and disposal. Read-only policies use the upstream runner.
- consoleState.js: bounded nested errors and atomic private status snapshots.
  The parent accepts only its child PID/workspace and configured root subsets.
- service.js: refresh status before model requests and after tool results; emit
  visible warnings, clear session grants after narrowing, remove closed status.
- consoleEnvironment.js / consoleAcl.ps1: targeted read-only host observations.
- schema.js / gateway.js: public schema projection; SDK validation stays.
- plugin.mjs / profile.js: private status path and owned runtime wiring.

Private real Windows regressions use Modify-only roots, protected and inaccessible
children; healthy workspace/extra writes succeed and failed/outside/removed/
read-only writes stay denied. No game data or paid provider is used.
