/*
 * mochi-multi-worker.js — worker module for the mochimulti selftest.
 * Registers globalThis.onmessage and answers requests.
 * Also imports the mochimulti native module directly to prove that the
 * *same* native plugin works inside a worker-owned runtime.
 */
import * as mm from 'mochimulti';

globalThis.__workerMod = mm.version();

globalThis.onmessage = (m) => {
    if (m && m.cmd === 'fact') {
        let f = 1;
        for (let i = 2; i <= Number(m.n); i++) f *= i;
        postMessage({ id: m.id, cmd: 'fact', result: Number(f).toString() });
        return;
    }
    if (m && m.cmd === 'sleeper') {
        let sum = 0;
        const until = Date.now() + Number(m.ms || 50);
        while (Date.now() < until) sum += 1;      /* busy loop on purpose */
        postMessage({ id: m.id, cmd: 'sleeper', spin: sum });
        return;
    }
    if (m && m.cmd === 'global') {
        /* proves the process-global registry is shared across runtimes */
        mm.globalSet(m.key, m.value);
        postMessage({ id: m.id, cmd: 'global', ok: true, readBack: mm.globalGet(m.key) });
        return;
    }
    if (m && m.cmd === 'nested') {
        /* a worker asking mochimulti for host facts about its own thread */
        postMessage({ id: m.id, cmd: 'nested', cores: mm.cores() });
        return;
    }
    if (m && m.cmd === 'io') {
        const h = mm.ioRead(m.path);
        if (mm.ioMode() === 1) {
            postMessage({ id: m.id, cmd: 'io', mode: 'async', handle: h });
        } else {
            postMessage({ id: m.id, cmd: 'io', mode: 'blocking', bytes: h.bytes });
        }
        return;
    }
    postMessage({ id: m && m.id, cmd: 'echo', data: m });
};