const phases = new Set(['validating','recovering','checking_folder','granting_access','starting_sandbox','selecting_child','testing_root','testing_child','cleanup','verified','recovered','failed','cancelled']);
// The worker, backend and native viewer share one bounded, attempt-bound record.
// Progress is evidence about this operation, never an approval or a percent done.
function matching(value, job, control) {
    return !!value && value.version === 1 && value.id === job.id && value.identity === job.identity && value.ticket === control.ticket &&
        value.requestDigest === control.ticketDigest && value.attempt === control.workerAttempt && value.mode === control.workerMode;
}
function proofMatches(value, job, control) {
    return !!value && value.attempt === control.workerAttempt && value.id === job.id && value.identity === job.identity &&
        value.ticket === control.ticket && value.requestDigest === control.ticketDigest && typeof value.ok === 'boolean';
}
function workerProgress(request, atomic, now = Date.now) {
    let phaseStartedAt = now(), previous = '', identity = {};
    return {
        identify(info) { identity = { workerPid: info.backendPid, workerStarted: info.backendStarted, workerExecutable: info.backendExecutable }; },
        write(phase, message, extra = {}) {
            if (!phases.has(phase)) throw Error('Unknown folder progress stage.');
            if (phase !== previous) { phaseStartedAt = now();previous = phase; }
            if (!request.progressFile) return;
            atomic(request.progressFile, { version: 1, id: request.id, identity: request.identity, ticket: request.ticket, requestDigest: request.ticketDigest,
                attempt: request.attempt, mode: request.mode, phase, message: String(message).slice(0,4000), phaseStartedAt, updatedAt: now(), ...identity, ...extra });
        },
    };
}
module.exports = { matching, proofMatches, workerProgress };
