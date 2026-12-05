// mm-slow-worker-mjs.js — a worker that runs LONG callbacks without checking
// for a stop, so the parent must escalate. Used to pin:
//   - the watchdog escalation path (cooperative stop cannot reach it)
//   - poolPost's refusal while a worker is revoked/stopping (MM_REV)
// Imported through the merged mochijsnative DLL only (no mochimulti import).
import * as mj from 'mochijsnative';

globalThis.onmessage = function (d) {
    const v = d || {};
    if (v.cmd === 'spin') {
        // a CPU-bound callback: it never yields to the dispatcher, so the
        // cooperative stop flag is invisible until the spin is over.
        const end = Date.now() + (v.ms || 3000);
        let x = 0;
        while (Date.now() < end) x = (x * 31 + 7) | 0;
        postMessage({ id: v.id, cmd: 'spin-done', checksum: x });
        return;
    }
    if (v.cmd === 'fact') {
        let r = 1;
        for (let i = 2; i <= (v.n || 1); i++) r *= i;
        postMessage({ id: v.id, cmd: 'fact', result: r });
        return;
    }
    postMessage({ cmd: 'echo', got: v });
};