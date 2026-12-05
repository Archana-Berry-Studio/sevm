/*
 * mochi-multi-worker-mjs.js — the same worker, but it imports ONE module:
 * mochijsnative (the merged DLL that carries the whole governor).
 *
 * This is the proof that a single DLL is enough EVERYWHERE: the main runtime,
 * the worker-owned runtime, and every realm. No mochimulti import.
 */
import * as mj from 'mochijsnative';

globalThis.__workerMod = mj.version + '/' + mj.engineVersion;

globalThis.onmessage = (m) => {
    if (m && m.cmd === 'fact') {
        let f = 1;
        for (let i = 2; i <= Number(m.n); i++) f *= i;
        postMessage({ id: m.id, cmd: 'fact', result: Number(f).toString() });
        return;
    }
    if (m && m.cmd === 'probe') {
        /* what the governor looks like inside a worker-owned runtime */
        postMessage({
            id: m.id,
            cmd: 'probe',
            hasPoolNew: typeof mj.nativeHandle.poolNew === 'function',
            hasLimits: typeof mj.nativeHandle.limits === 'function',
            hasWorkerKill: typeof mj.nativeHandle.workerKill === 'function',
            hasGlobalSet: typeof mj.nativeHandle.globalSet === 'function',
            hosts_version: mj.version,
            engines_version: mj.engineVersion,
            cores: mj.cores()
        });
        return;
    }
    if (m && m.cmd === 'global') {
        /* the worker writes into the process-global registry through the
         * merged DLL; the main runtime must read it back through the same DLL */
        mj.globalSet(m.key, m.value);
        postMessage({ id: m.id, cmd: 'global', ok: true, readBack: mj.globalGet(m.key) });
        return;
    }
    if (m && m.cmd === 'io') {
        /* the raw native calls are synchronous in blocking mode. Note: the io
         * mode belongs to the DLL, not to a runtime -- the worker flipping it
         * is visible to the main runtime (same DLL instance). */
        const n = mj.nativeHandle;
        const p = 'E:/tmp/gap-t10-worker.txt';
        const modeBefore = n.ioMode();
        n.ioSetMode(0);
        const w = n.ioWrite(p, 'written inside the worker runtime');
        const r = n.ioRead(p);
        postMessage({
            id: m.id, cmd: 'io',
            modeBefore, modeAfter: n.ioMode(),
            wroteBytes: w.bytes, readBytes: r.bytes,
            readOk: r.ok === true
        });
        return;
    }
    if (m && m.cmd === 'limits') {
        /* the governor limit table is one per DLL: read it from the worker */
        postMessage({ id: m.id, cmd: 'limits', limits: mj.limits() });
        return;
    }
    postMessage({ id: m && m.id, cmd: 'echo', data: m });
};