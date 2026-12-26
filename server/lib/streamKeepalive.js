// Blank NDJSON lines keep idle streams active without creating chat messages.
function keepAlive(res, interval = 15000) {
    const timer = setInterval(() => {
        if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write('\n');
    }, interval);
    timer.unref();
    const stop = () => clearInterval(timer);
    res.once('close', stop);
    res.once('finish', stop);
    return stop;
}
module.exports = { keepAlive };
