# Extra writable folders

Do not edit generated server/data/harness-prototype/profile.json. The companion
rewrites it when starting an engine, to select the current workspace and private
gateway. Edit the adjacent writable-roots.json instead:

    {
      "version": 1,
      "additionalWritableRoots": ["D:/Projects/MyProject"]
    }

Use physical absolute directories that exist on that PC, with no symlink or
junction ancestors. The list may contain up to sixteen folders. The conversation's
ordinary main workspace stays available. The configured folders also allow
console writes; existing native/MCP/file tools retain their own access policies.
The list is machine-specific; app/server updates must not replace it with another
PC's paths. No example folder is granted automatically.

The file is created once and re-read at the next task/turn. A first upgrade can
recover additionalWritableRoots from an edited generated profile if the permanent
file does not yet exist. Once it exists, only the permanent file owns the list.
Malformed settings produce an error and remain unchanged. Saving app settings or
regenerating profiles does not reset this file.

Remove a folder from the list to revoke it for subsequent turns. A changed list
replaces the warm engine and clears session command allowances. Stop current work
first if access must end immediately. Ordinary console approval remains separate;
extra folders do not grant administrator rights. Windows needs the account to be
able to manage the selected folders' ACLs, as with the primary workspace.

This upgrade pins @deepseek-ai/dsh 0.2.2-rc.1 and needs Node >=24.9.0 in the backend
process (tested with 24.10.0). The pinned release supports the extra policy field,
but its standard Windows provider rejects it. The companion's small Windows-only
adapter uses its existing ACL/restricted-token runner, binding its capability SID
to the complete physical root set. No common parent or unconfined fallback is
granted. Read-only and the provider's private temporary space remain unchanged.
Directory grants added by the adapter are revoked when that engine is disposed.
Failed extra-root provisioning is reported and isolated so later restricted
workspace commands can continue. Requested/effective roots remain distinct;
see [ACL recovery and diagnostics](ACL_RECOVERY.md). Protected children still
need their own correct Windows access; the app does not reset tree permissions.
Windows enforcement retains the SDK's partial file-policy limitations; reads and
network are not isolated. No native binary or additional service was introduced.

Code: lib/harness/writableRoots.js owns persistence/migration/validation;
service.js binds the same root set to engine reuse and console allowances;
profile.js carries it into sandbox-policy; windowsWritableRoots.mjs fills the
pinned Windows runner gap. plugin.mjs registers it only in the child runtime.
chat.js and get_console_environment show the effective folders to the model.

Stop the backend before replacing its optional runtime. In server/harness-runtime:

    npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/

The explicit official registry avoids the stale-version response observed from
the default registry during this update; it does not change global npm settings.
Do not copy node_modules from an older runtime over this one. The root settings
file, personal chats, voice service and Unreal assets are separate from this install.

Upstream API: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/sandbox/sandbox-policy/README.md
