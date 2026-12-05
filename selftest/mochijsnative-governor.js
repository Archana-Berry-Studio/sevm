/*
 * selftest/mochijsnative-governor.js — one-door steering:
 * the whole mochimulti governor surface is reachable through mochijsnative.
 * Run: mbjs.exe -m selftest/mochijsnative-governor.js
 */
import * as mj from '../node_modules/mochijsnative/index.js';

const results = [];
function check(name, cond) {
    results.push({ name, ok: !!cond });
    console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
}

/* 1. flat re-export of the governor surface through the mochijsnative door */
check('flat: control() is a function', typeof mj.control === 'function');
check('flat: poolNew is a function', typeof mj.poolNew === 'function');
check('flat: setLimits is a function', typeof mj.setLimits === 'function');
check('flat: errorCodes is a function', typeof mj.errorCodes === 'function');
check('flat: workerKill is a function', typeof mj.workerKill === 'function');
check('flat: watchdog is a function', typeof mj.watchdog === 'function');
check('flat: globalSet is a function', typeof mj.globalSet === 'function');
check('flat: mutexNew is a function', typeof mj.mutexNew === 'function');
check('flat: ioAwait is a function', typeof mj.ioAwait === 'function');
check('flat: inventory is a function', typeof mj.inventory === 'function');
check('flat: cores() >= 1', typeof mj.cores === 'function' && mj.cores() >= 1);

/* 2. fail-closed codes are published */
const codes = mj.errorCodes();
check('errorCodes has MM_WLE', /Worker Limit Exceeded/.test(codes.MM_WLE));
check('errorCodes has MM_CLE', /Context Limit Exceeded/.test(codes.MM_CLE));
check('errorCodes has MM_MxLE', /Mutex Limit Exceeded/.test(codes.MM_MxLE));

/* 3. version is still mochijsnative's own (local export shadows the star re-export) */
check('version is a string (mochijsnative own)', typeof mj.version === 'string');
check('multi.version reachable on the namespace', mj.multi && mj.multi.version);

/* 4. friendly object-style API is on the namespace too */
check('namespace: multiworkers is a function', mj.multi && typeof mj.multi.multiworkers === 'function');
check('namespace: control is a function', mj.multi && typeof mj.multi.control === 'function');
check('named alias governor === namespace', mj.governor === mj.multi);

/* 5. default export carries the namespace + governor alias */
check('default.multi === namespace', mj.default && mj.default.multi === mj.multi);
check('default.governor === namespace', mj.default && mj.default.governor === mj.multi);

/* 6. drive a real worker through the mochijsnative door */
const pool = mj.poolNew(1, 'selftest/mochi-multi-worker.js', null);
check('poolNew gave a pool', pool >= 0);
mj.poolPost(pool, 0, JSON.stringify({ cmd: 'fact', n: 5, id: 'door1' }));
let got = null;
for (let i = 0; i < 20 && !got; i++) {
    const msgs = mj.poll(200);
    for (const m of msgs) {
        if (m.data && m.data.cmd === 'fact') { got = m.data.result; }
    }
}
check('worker answered fact(5)=120 through mochijsnative', Number(got) === 120);
mj.poolTerminate(pool);

/* 7. fail-closed MxLE through the door */
mj.setLimits({ maxMutexes: 2 });
const m1 = mj.mutexNew('door-m1', 1000);
const m2 = mj.mutexNew('door-m2', 1000);
let mxle = false;
try { mj.mutexNew('door-m3', 1000); } catch (e) { mxle = /Mutex Limit Exceeded/.test(String(e)); }
check('MxLE enforced via the mochijsnative door', m1 >= 0 && m2 >= 0 && mxle);
mj.mutexDelete(m1); mj.mutexDelete(m2);

/* 8. mochijsnative core still works (no regression) */
const rt = new mj.Runtime();
const cx = rt.context();
const n = cx.eval('40 + 2').toNumber();
check('mochijsnative core eval still works', n === 42);
cx.close(); rt.close();

/* 9. usage returns to baseline after the door's worker is gone */
const inv = mj.inventory();
check('inventory usage back to 0 workers/threads', inv.usage.workers === 0 && inv.usage.threads === 0);

const fails = results.filter(r => !r.ok).length;
console.log('\n--- ' + results.filter(r => r.ok).length + ' passed, ' + fails + ' failed ---');
if (fails) throw new Error(fails + ' assertion(s) failed');
