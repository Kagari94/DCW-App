// Pocket's model serves one request at a time. Precision changes use this same
// queue so a reload cannot race an in-flight streaming or buffered request.
let pending = Promise.resolve();
function withPocketTtsLock(fn) {
    const run = pending.then(fn, fn);
    pending = run.then(() => {}, () => {});
    return run;
}
module.exports = { withPocketTtsLock };
