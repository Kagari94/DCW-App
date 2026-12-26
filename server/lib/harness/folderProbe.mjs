// Fixed verifier/recovery, independent of the review window and backend lifetime.
// Only the selected physical root and one ordinary child receive disposable tests.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { externalGrantFactory, recoverExternalGrants } from './externalAclGrant.mjs';
import records from './folderPreparation.js';
import stages from './folderProgress.js';
import host from './consoleEnvironment.js';
import diagnostic from '../diagnostic-logs.cjs';
import { findProbePython, probePythonDirectories } from './pythonFolderProbe.mjs';
const marker = process.argv.indexOf('--companion-folder-probe');if (marker < 0 || !process.argv[marker + 1]) throw Error('Missing fixed worker request.');
const execute = promisify(execFile), input = process.argv[marker + 1], stat = fs.lstatSync(input);
if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536) throw Error('Invalid folder probe request.');
const request = JSON.parse(fs.readFileSync(input, 'utf8'));
const logs = diagnostic.getLogs(), bootstrap = process.argv.indexOf('--bootstrap-log');if (bootstrap >= 0) logs.claim(process.argv[bootstrap + 1]);
const cancelled = () => { try { return JSON.parse(fs.readFileSync(request.cancelFile, 'utf8')).ticket === request.ticket; } catch { return false; } };
const progress = stages.workerProgress(request, records.atomic);
let progressWarning = '', phase = 'validating';
const report = (next, message, extra = {}) => {
    phase = next;try { progress.write(next, message, extra); } catch (error) { progressWarning = error.message.slice(0,1000); }
};
const checkCancel = () => { if (cancelled()) throw Error('Verification cancelled; Windows preparation remains applied.'); };
let grant, tempGrant, sandbox, probeIdentity, probeTemp, outcome, failedPath = '', protectedChildren = 0, inaccessibleChildren = 0;
const proofs = [];
try {
    if (request.version !== 1 || !['probe', 'recover'].includes(request.mode)) throw Error('Invalid fixed folder worker mode.');
    report('validating','Loading the restricted runtime and checking the selected folder.');
    records.physical(request.path);fs.mkdirSync(request.journalDirectory, { recursive: true });records.physical(request.journalDirectory);
    const inspect = async folder => JSON.parse((await execute(request.helper, ['--inspect-folder', folder], { windowsHide: true, timeout: 15000, maxBuffer: 65536 })).stdout);
    const rootInfo = await inspect(request.path);
    if (rootInfo.identity !== request.identity) throw Error('Selected folder was replaced before verification.');
    progress.identify(rootInfo);
    const runtime = createRequire(path.join(request.runtimeRoot, 'package.json'));
    const sdk = await import(pathToFileURL(runtime.resolve('@deepseek-ai/dsh-sandbox-windows-acl')).href);
    report('recovering','Reconciling recorded retired sandbox access. Windows may need time to propagate metadata.');
    recoverExternalGrants(sdk, request.runtimeRoot, request.journalDirectory, request.path);
    if (request.mode === 'recover') outcome = { ok: true, recovered: true, note: 'Recorded retired sandbox access reconciled.' };
    else {
        checkCancel();
        report('checking_folder','Checking the root identity before restricted verification.');
        const identity = probeIdentity = path.join(request.runtimeHome, 'probe-identities', crypto.randomUUID());fs.mkdirSync(identity, { recursive: true });records.physical(identity);
        report('granting_access','Preparing temporary restricted access. Windows does not report a percentage for permission/label propagation.');
        grant = externalGrantFactory(sdk, request.runtimeRoot, request.journalDirectory).create(sdk.workspaceWriteSid(identity));grant.add(request.path);
        probeTemp=path.join(request.runtimeHome,'probe-temp',crypto.randomUUID());fs.mkdirSync(probeTemp,{recursive:true});records.physical(probeTemp);
        // This new private temp tree has no user baseline to restore. Use the
        // SDK's ordinary revocable temp grant, not the external-root journal.
        tempGrant=sdk.AclWriteGrant.create(sdk.tempWriteSid(probeTemp));tempGrant.add(probeTemp);
        checkCancel();report('starting_sandbox','Starting the confined verification process.');
        sandbox = new sdk.AclSandbox({ writableDirs: [request.path], tempDir: probeTemp, writeSid: sdk.workspaceWriteSid(identity), tempWriteSid:sdk.tempWriteSid(probeTemp), mode: 'workspace-write', manageDacls: false });await sandbox.init();
        const python=await findProbePython(),pythonContext={roots:[request.path],writeSid:sdk.workspaceWriteSid(identity),temp:probeTemp,tempSid:sdk.tempWriteSid(probeTemp)};
        const folders = [request.path];let inspected = 0;
        report('selecting_child','Selecting at most one ordinary inheriting child; no recursive scan.');
        for (const entry of fs.readdirSync(request.path, { withFileTypes: true })) {
            if (++inspected > 256 || folders.length > 1) break;
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const child = path.join(request.path, entry.name);
            try { const info = await inspect(child);if (info.inheritanceProtected) { protectedChildren++;continue; }folders.push(child); } catch { inaccessibleChildren++; }
        }
        for (const folder of folders) {
            checkCancel();failedPath = folder;
            report(folder === request.path ? 'testing_root' : 'testing_child','Testing restricted write, readback and deletion: ' + folder,{ path: folder, proofs });
            const file = path.join(folder, '.dca-access-probe-' + crypto.randomUUID() + '.tmp'), value = crypto.randomUUID();
            const quote = text => "'" + text.replaceAll("'", "''") + "'";
            // These cmdlets work in ConstrainedLanguage; no shell-mode exception.
            const command = `$ErrorActionPreference='Stop';$p=${quote(file)};$v=${quote(value)};$created=$false;` +
                `try{New-Item -Path $p -ItemType File -ErrorAction Stop|Out-Null;$created=$true;Set-Content -LiteralPath $p -Value $v -NoNewline -Encoding UTF8;if((Get-Content -LiteralPath $p -Raw) -cne $v){throw 'Probe readback mismatch'};Remove-Item -LiteralPath $p;$created=$false;'restricted-write-read-delete-ok'}finally{if($created -and (Get-Content -LiteralPath $p -Raw) -ceq $v){Remove-Item -LiteralPath $p}}`;
            const child = sandbox.spawn({ command: host.resolvePowerShell(), args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], cwd: request.path });
            const result = await child.wait();
            if (result.exitCode !== 0 || !String(result.stdout).includes('restricted-write-read-delete-ok')) throw Error('Restricted probe failed for ' + folder + ': ' + String(result.stderr).slice(-2500));
            const proof={path:folder,writeReadDelete:true};proofs.push(proof);
            if(python){checkCancel();report(folder===request.path?'testing_root':'testing_child','Testing Python private temporary folders, nested process and normal-user cleanup: '+folder,{path:folder,proofs});proof.pythonTemporaryDirectories={status:'verified',...await probePythonDirectories(sandbox,folder,pythonContext,python)};}
            else proof.pythonTemporaryDirectories={status:'not_tested',reason:'No local Python executable found. No interpreter was downloaded.'};
            failedPath = '';
        }
        outcome = { ok: true, proofs, protectedChildrenObserved: protectedChildren, inaccessibleChildrenObserved: inaccessibleChildren, childTested: proofs.length > 1,
            note: 'Restricted write/read/delete verified for the root' + (proofs.length > 1 ? ' and one inheriting child.' : '; no inheriting child selected within the bounded scan.') + (python?' Python private folders, nested process, private temp and normal-user cleanup passed.':' Python private-folder compatibility was NOT TESTED: no local Python found.') + ' Other descendants were not tested.' };
    }
} catch (error) {
    outcome = { ok: false, error: error.message, failedPath, failedPhase: phase, cancelled: cancelled(), proofs, protectedChildrenObserved: protectedChildren, inaccessibleChildrenObserved: inaccessibleChildren };
} finally {
    // Publish a final result only after both sandbox and capability cleanup finish.
    // Closing the review window never changes this worker's cancellation file.
    report('cleanup','Removing temporary test access and disposable verification state.',{ proofs });
    const errors = [];
    if (sandbox) try { sandbox.dispose(); } catch (error) { errors.push(error.message); }
    if (tempGrant) try { tempGrant.dispose(); } catch (error) { errors.push(error.message); }
    if (grant) try { grant.dispose(); } catch (error) { errors.push(error.message); }
    if (probeTemp) try { fs.rmdirSync(probeTemp); } catch (error) { if(error.code!=='ENOENT')errors.push('Private temp cleanup: '+error.message); }
    if (probeIdentity) try { fs.rmdirSync(probeIdentity); } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') errors.push(error.message); }
    outcome ||= { ok: false, error: 'Verification ended without a result.' };
    outcome.cleanupComplete = errors.length === 0;
    if (errors.length) outcome = { ...outcome, ok: false, cleanupError: errors.join(' | '), error: (outcome.error ? outcome.error + ' | ' : '') + 'Temporary-access cleanup needs attention: ' + errors.join(' | ') };
    if (outcome.ok && request.mode === 'probe' && cancelled()) outcome = { ...outcome, ok: false, cancelled: true, error: 'Verification cancelled; Windows preparation remains applied.' };
    if (progressWarning) outcome.progressWarning = progressWarning;
    const finalPhase = outcome.ok ? (request.mode === 'recover' ? 'recovered' : 'verified') : outcome.cancelled && outcome.cleanupComplete ? 'cancelled' : 'failed';
    report(finalPhase,outcome.ok ? outcome.note : outcome.error,{ proofs, cleanupComplete: outcome.cleanupComplete });
    records.atomic(request.resultFile,{ ...outcome, attempt: request.attempt, id: request.id, identity: request.identity, ticket: request.ticket, requestDigest: request.ticketDigest });
    if (!outcome.ok) process.exitCode = 1;
    try { fs.unlinkSync(input); } catch {}
}
