# Windows extra writable folders

Open Settings > Agent & automation > Permissions > Console & folders. The Folder
permissions section edits additional writable folders directly: one existing
physical folder per line, or Browse / add folder. Review and save folders stops
the owned engine and opens a native window showing the old and new list. Saving
requires physical approval. Removing a folder stops future requested sandbox
access; it does not remove a Windows preparation rule. Use Review Undo for that.

The existing `server/data/harness-prototype/writable-roots.json` remains the only
root-list setting. No manual file hunt, second configuration or new service is
needed. Polling preserves an unfinished draft. An external edit conflicts with
Save rather than being overwritten. A malformed list or a disappeared folder
can be corrected through the same editor without silently resetting the file.
Choose at most 16 physical project folders outside backend/private storage;
whole drives, symlinks and junctions are refused. Parent-process identity and a
revision check bind the native review to this backend and exact previous file.
An HTTP request, forged header or model response cannot approve a list change.

Each configured folder has Review folder setup even with zero agent proposals.
A validated ACL failure also offers one deduplicated setup card when the fixed
host inspector confirms ownership, WRITE_DAC and missing WRITE_OWNER. NTFS alone
does not guarantee these rights, including on a fresh inheriting folder. Unknown
failures show diagnosis rather than an unsupported automatic repair. Command
allowance, host rights, folder setup and restricted-probe success are distinct.
The page shows actual account/owner, rights, filesystem, runtime and component
status. Missing/old helpers, old backends and unavailable local tickets are errors.
Review uses the existing helper in a fixed non-elevated mode; only physical user
input approves it. Failed commands are never replayed automatically.

The review lists the physical path, Windows account/SID, reason and inheritance
scope. It adds only that account's inheritable WRITE_OWNER, which Windows requires
for the SDK's integrity label. It does not change owner, grant Full Control, reset
denies/protected children, enable privileges or give the agent an unrestricted
token. Existing owner/account mismatch or missing WRITE_DAC is refused.

Preparation persists under `%LOCALAPPDATA%/DesktopCompanion/FolderPreparations`.
After approval a fixed restricted probe writes/reads/deletes one UUID file at the
root and one ordinary inheriting child, if found in a bounded top-level scan. This
does not guarantee every descendant works. Large inheritance updates take time;
cancel waits for the Windows call and then removes the unfinished added rule.
Keep the backend running until confirmation when possible.

The review now follows both steps: Windows permission application, then backend
restricted verification. It shows the current phase, activity and elapsed time.
Windows permission/label propagation does not supply a percentage. Long elapsed
time alone cannot prove progress; a long-running stage is labelled explicitly.
After the Windows step the button reads Close (verification continues). Closing
at that stage does not cancel the independent verifier. During the actual Windows
update, Cancel still requests safe cleanup after that Windows call returns.

The top of Folder permissions retains active status and the latest outcome. The
result lists root/child coverage, temporary-access cleanup, actual errors and the
worker log. Only the current attempt's successful tests plus cleanup count as
verified. Failed/cancelled checks leave the preparation visible for separate Undo;
they are not readiness. Rechecking interrupted status cannot turn a completed
result into interrupted. Active status refreshes promptly; idle polling stays slow.

View verification status (read-only) opens the existing helper without starting,
approving, cancelling or changing an operation. It can follow an older run whose
approval ticket has expired: expiry prevents new approval, not observation. Older
workers expose only their recorded stage/result and process presence, not detailed
phases or reliable creation identity. Process presence is not proof of progress.
To observe a main-PC run without restarting it, update only App (close the old
review and Unreal app first; leave its backend running), then open that status
view. New detailed phases require the Backend update and a subsequently started
verification. Install Backend/optional Project later, after the existing run has
finished or you have deliberately cancelled it safely. Never overwrite running
backend sources to try to add phases to an already loaded worker.

In Permissions, **Disable all prepared folder access** stops model access without
silently changing Windows permissions. **Review Undo** stops the owned engine,
reconciles recorded retired grants, and directly reviews removal of only DCA's
exact account rule. Other rules/owner/inheritance protection survive. A replaced
folder or uncertain retired capability blocks repair and retains its record.
Use **Check interrupted status** after a crash; it never replays approval. A live
helper/worker must finish before a fresh operation. No HTTP/model approval exists.

Private capability state now lives under local app data/AutomationRuntime per host,
independent of a transferred backend drive. Existing personal root settings and
old runtime folders stay in place. Temporary external SDK guards are cleaned only
with recorded baseline/physical identity and ownership proof under the SDK lock;
pre-existing/shared/unknown guards are preserved. Diagnostics use Logs/Harness.

Code ownership: `CompanionFolderAccess.h` owns fixed native inspection/review/ACE
mutation; `folderPreparation.js` owns durable control/receipts and revocation;
`CompanionRootSettings.h` owns the separately reviewed fixed root-list replacement;
`folderRootSettings.js` prepares its ticket, cancellation and interrupted-status
checks. A committed list survives a later cancellation. Review metadata keeps
eight recent entries plus records younger than seven days, capped at 32; locked/unrecognized
records are retained. Prior settings are kept only in the private review receipt.
`folderProbe.mjs` owns the fixed confined verification. `folderProgress.js` binds
worker phase/result records to their ticket and attempt;
`CompanionFolderProgress.h` reads those records without rewriting the native
permission-completion trigger. Separate writers preserve the background handoff.
`externalAclGrant.mjs` owns temporary grant cleanup for pinned SDK 0.2.2-rc.1. Revalidate ABI and real Windows
tests before changing SDK versions. No source character, cloth or rendering change.


## Python private temporary folders (v1.0.6)

Windows workspace-write commands now receive a process-local Python startup hook.
It keeps mode 0700 directories private to the owner/admin accounts and the actual
live workspace or private-temp capability, including nested temporary folders.
It preserves the SDK's delete-child guard and excludes WRITE_DAC/WRITE_OWNER from
the capability. OWNER RIGHTS is local to each private directory; inheriting that
pseudo-SID prevented nested protected directory creation in the Windows tests.
System Python, voice/importer processes and unconfined/read-only behavior are
unchanged. Existing startup hooks/PYTHONPATH are preserved. No SDK/dependency
upgrade, administrator token or unrestricted retry is involved.

The independent verifier additionally tests private temporary directories, nested
Python writes, private-temp cleanup and normal-user enumeration/removal at the
root and selected child. A missing local Python is explicitly NOT TESTED; nothing
is downloaded. Other descendants and other Python installations remain untested.
Close still leaves the verifier running, and final success still requires access
cleanup. Existing successful v1.0.5 proofs did not cover this new case.

Python -I, -E and -S, overridden PYTHONPATH and embedded runtimes can bypass startup
compatibility. get_console_environment explains this limit. Its optional inspectPath
now reports a bounded normal-host descriptor including integrity label, specific
access checks, restricted-token status and enumeration accessibility. A denied
enumeration is not an empty folder. These diagnostics never change permissions.
An agent's restricted Access denied does not imply Windows Explorer is locked out;
the user confirmed Explorer can manage the reported folders. Do not reset a whole
research tree or take ownership based only on a restricted command's failure.

Code: pythonPrivateDirectories.mjs adds only the confined runner prefix;
pythonPrivateRunner.mjs preserves the pinned SDK runner and supplies child-local
context; python/sitecustomize.py chains the existing startup hook;
python/companion_private_dirs.py validates the token and creates the private ACL;
pythonFolderProbe.mjs plus python/folder_probe.py own the bounded test. The SDK
remains responsible for token/process/cancellation and root/temp grant boundaries.
Rollback: restore these backend files and the previous windowsWritableRoots,
folderProbe, consoleEnvironment and consoleAcl from v1.0.5 together, then restart
the backend. No character data or global Python setting needs restoring.
