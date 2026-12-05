// mm-t10-onedll-worker.js — ONE DLL, everywhere: main runtime AND worker runtime.
//
// The mochimulti worker imports the separate mochimulti module, which is a
// second module inside the worker. The claim this pins: with the merged DLL,
// a worker that imports ONLY mochijsnative gets the whole governor in its own
// worker-owned runtime, and the process-global context is shared between the
// two runtimes through that one DLL.
//
// Run: E:/bcf/mochiberry/build_manual/mbjs.exe -m selftest/mm-t10-onedll-worker.js
const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}

const WORKER = 'selftest/mochi-multi-worker-mjs.js';
const base = n.poolNew(1, WORKER, null);
ok(n.workers().length === 1, 'one worker started through the merged DLL');

/* ---- the governor exists inside the worker-owned runtime ------------- */
n.poolPost(base, 0, JSON.stringify({ cmd: 'probe', id: 'p1' }));
let probe = null;
const t0 = Date.now() + 10000;
while (!probe && Date.now() < t0) {
    for (const m of n.poll(100)) if (m.data && m.data.cmd === 'probe') probe = m.data;
}
ok(probe !== null, 'the worker answered the probe');
ok(probe && probe.hasPoolNew === true, 'governor present inside the worker runtime (poolNew)');
ok(probe && probe.hasLimits === true, 'governor limits readable inside the worker runtime');
ok(probe && probe.hasWorkerKill === true, 'workerKill present inside the worker runtime');
ok(probe && probe.hasGlobalSet === true, 'global context present inside the worker runtime');
ok(probe && probe.hosts_version === mj.version, 'worker sees the same mochijsnative version');
ok(probe && probe.engines_version === mj.engineVersion, 'worker sees the same engine version');
ok(probe && Number(probe.cores) === n.cores(), 'worker reports the same core count');

/* ---- the process-global context crosses the runtime boundary --------- */
n.poolPost(base, 0, JSON.stringify({ cmd: 'global', key: 't10key', value: '4242', id: 'g1' }));
let glob = null;
for (let i = 0; i < 100 && !glob; i++) {
    for (const m of n.poll(100)) if (m.data && m.data.cmd === 'global') glob = m.data;
}
ok(glob !== null && glob.ok === true, 'the worker wrote the global key');
ok(n.globalGet('t10key') === '4242',
    'process-global context shared: the worker wrote, the MAIN runtime read it back');
ok(mj.globalContext().get('t10key') === '4242',
    'the friendly helper sees the same global value');

/* ---- one limit table, one DLL (read from inside the worker) ---------- */
n.poolPost(base, 0, JSON.stringify({ cmd: 'limits', id: 'l1' }));
let lim = null;
for (let i = 0; i < 100 && !lim; i++) {
    for (const m of n.poll(100)) if (m.data && m.data.cmd === 'limits') lim = m.data;
}
ok(lim !== null && lim.limits.max_workers === n.limits().max_workers,
    'worker and main runtime see the SAME governor limits (one DLL, one state)');

/* ---- IO inside the worker through the one DLL, and the mode is global - */
n.poolPost(base, 0, JSON.stringify({ cmd: 'io', id: 'i1' }));
let io = null;
for (let i = 0; i < 100 && !io; i++) {
    for (const m of n.poll(100)) if (m.data && m.data.cmd === 'io') io = m.data;
}
ok(io !== null && io.wroteBytes === io.readBytes, 'worker read back what it wrote through the one DLL');
ok(io !== null && io.readBytes === 'written inside the worker runtime'.length,
    'the worker IO byte count is the real one');
ok(n.ioMode() === 0, 'the io mode belongs to the DLL: the worker flipped it and the main runtime sees it');

/* ---- the governor still works from the main runtime ------------------ */
n.poolPost(base, 0, JSON.stringify({ cmd: 'fact', n: 5, id: 'f1' }));
let fact = null;
for (let i = 0; i < 100 && !fact; i++) {
    for (const m of n.poll(100)) if (m.data && m.data.cmd === 'fact') fact = m.data;
}
ok(Number(fact && fact.result) === 120, 'worker answered fact(5)=120 through the one DLL');
ok(JSON.stringify(mj.control().workers()) === JSON.stringify(n.workers()),
    'one state: control().workers() equals the native handle');
n.poolTerminate(base);
ok(n.inventory().usage.workers === 0, 'no accumulation: workers back to 0 after terminate');

console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;