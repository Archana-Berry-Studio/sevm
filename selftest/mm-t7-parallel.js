/*
 * mm-t7-parallel.js — proof that work really runs on several cores, and that
 * the context limit (CLE) blocks further workers.
 *   1. 4 workers each spin for 600 ms: wall time must be ~600 ms, not 4x600 ms.
 *   2. max_contexts drops → the next pool start fails closed with MM_CLE.
 * Run: mbjs.exe selftest/mm-t7-parallel.js
 */
import { loadNative } from '../mochinode/index.js';
const n = await loadNative('mochimulti');
const workerPath = 'selftest/mochi-multi-worker.js';

const fails = [];
const ok = (name, cond, detail) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  ->  ' + detail : ''}`);
    if (!cond) fails.push(name);
};

const cores = n.cores();
console.log(`     cores=${cores}`);
ok('host reports more than one core', cores >= 2, `cores=${cores}`);

/* ---- 1. four jobs, four workers, one wall-clock ---- */
const base = n.poolNew(4, workerPath, null);
let online = 0;
for (let i = 0; i < 40 && online < 4; i++) {
    for (const m of n.poll(100)) if (m.data && m.data.__mm_event === 'online') online++;
}
ok('4 workers online', online === 4, `online=${online}`);

const t0 = Date.now();
for (let i = 0; i < 4; i++) n.poolPost(base, i, JSON.stringify({ cmd: 'sleeper', ms: 600, id: `s${i}` }));
let spins = 0;
for (let i = 0; i < 100 && spins < 4; i++) {
    for (const m of n.poll(100)) if (m.data && m.data.cmd === 'sleeper') spins++;
}
const wall = Date.now() - t0;
console.log(`     wall=${wall}ms for 4 x 600ms of spinning (serial would be >=2400ms)`);
ok('4 x 600ms of work completed in far less than 2400ms', wall < 2000, `wall=${wall}ms`);
ok('all 4 workers answered', spins === 4, `spins=${spins}`);
console.log('     usage during the pool:', JSON.stringify(n.inventory().usage));
n.poolTerminate(base);

/* ---- 2. CLE: the context limit stops the next pool ---- */
const savedCtx = n.limits().max_contexts;
n.setLimits({ maxContexts: 0 });
let cleThrew = false;
try { n.poolNew(2, workerPath, null); } catch (e) {
    cleThrew = /MM_CLE/.test(String(e && e.code) + String(e && e.message));
}
ok('maxContexts=0 makes worker start fail closed with MM_CLE', cleThrew);
n.setLimits({ maxContexts: savedCtx });

const base2 = n.poolNew(1, workerPath, null);
ok('pool starts again once the limit is restored', n.poolSize(base2) === 1);
n.poolTerminate(base2);

console.log(fails.length ? `\nPARALLEL FAILED: ${fails.join(', ')}` : '\nPARALLEL OK: real multicore, CLE enforced');
if (fails.length) throw new Error('parallel assertions failed');