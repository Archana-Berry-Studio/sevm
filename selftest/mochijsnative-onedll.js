/*
 * selftest/mochijsnative-onedll.js — one-DLL proof: mochijsnative.dll ALONE
 * (the merged build) carries the whole governor surface and drives a worker.
 * Uses the raw module handle (nativeHandle), NOT the separate mochimulti module.
 * Run: mbjs.exe -m selftest/mochijsnative-onedll.js
 */
import { nativeHandle as n } from '../node_modules/mochijsnative/index.js';

const results = [];
function check(name, cond) {
    results.push({ name, ok: !!cond });
    console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
}

/* the merged module exposes mochijsnative's own 65 + the governor surface */
check('raw handle has governor (poolNew)', typeof n.poolNew === 'function');
check('raw handle has governor (setLimits)', typeof n.setLimits === 'function');
check('raw handle has governor (errorCodes)', typeof n.errorCodes === 'function');
check('raw handle has governor (watchdog)', typeof n.watchdog === 'function');
check('raw handle has governor (contextRevoke)', typeof n.contextRevoke === 'function');
check('raw handle cores() = 4', n.cores && n.cores() === 4);
check('raw handle still has mochijsnative core (runtimeNew)', typeof n.runtimeNew === 'function');

/* fail-closed codes from the one DLL */
const codes = n.errorCodes();
check('MM_WLE published', /Worker Limit Exceeded/.test(codes.MM_WLE));
check('MM_MxLE published', /Mutex Limit Exceeded/.test(codes.MM_MxLE));

/* drive a real worker through the one DLL */
const pool = n.poolNew(1, 'selftest/mochi-multi-worker.js', null);
check('poolNew via one DLL', pool >= 0);
n.poolPost(pool, 0, JSON.stringify({ cmd: 'fact', n: 5, id: 'od1' }));
let got = null;
for (let i = 0; i < 20 && got === null; i++) {
    const msgs = n.poll(200);
    for (const m of msgs) if (m.data && m.data.cmd === 'fact') got = m.data.result;
}
check('worker fact(5)=120 via one DLL', Number(got) === 120);
n.poolTerminate(pool);

/* MxLE fail-closed via one DLL */
n.setLimits({ maxMutexes: 2 });
const m1 = n.mutexNew('od-m1', 1000);
const m2 = n.mutexNew('od-m2', 1000);
let mxle = false;
try { n.mutexNew('od-m3', 1000); } catch (e) { mxle = /Mutex Limit Exceeded/.test(String(e)); }
check('MxLE enforced via one DLL', m1 >= 0 && m2 >= 0 && mxle);
n.mutexDelete(m1); n.mutexDelete(m2);

/* anti-numpuk: usage returns to zero after the worker is gone */
const inv = n.inventory();
check('usage back to 0 workers/threads', inv.usage.workers === 0 && inv.usage.threads === 0);

const fails = results.filter(r => !r.ok).length;
console.log('\n--- ' + results.filter(r => r.ok).length + ' passed, ' + fails + ' failed ---');
if (fails) throw new Error(fails + ' assertion(s) failed');
