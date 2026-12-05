// mochijsnative gap-fix proof: one steering door, ONE governor state.
//
// The gaps this pins down (each was a real defect before the fix):
//   1. control()/multiworkers()/globalContext() used to live on the SEPARATE
//      mochimulti module, i.e. a SECOND governor: a pool created through
//      poolNew was invisible to control().workers() (returned []).
//   2. mochijsnative had a HARD static import of the mochimulti JS package,
//      so it could not load without it even though the merged DLL carries the
//      whole surface.
//   3. the governor's own version was dropped by the merge (name collision)
//      and was unreachable in the one-DLL build.
//   4. handleStats() (engine) and inventory() (governor) were two doors that
//      could disagree; there was no merged view.
//
// Run: E:/bcf/mochiberry/build_manual/mbjs.exe -m selftest/mochijsnative-singlestate.js
const mj = await import('../node_modules/mochijsnative/index.js');

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}

const native = mj.nativeHandle;
ok(typeof native.poolNew === 'function', 'merged DLL carries the governor natively');

/* ---- gap 1: ONE worker table, visible through every door ------------- */
const base = native.poolNew(1, 'selftest/mochi-multi-worker.js', null);
const byFlat = JSON.stringify(native.workers());
const byHelper = JSON.stringify(mj.control().workers());
ok(byFlat === byHelper, 'gap1: control().workers() sees the same pool as the native handle');
ok(byFlat.indexOf('"id":1') >= 0, 'gap1: the pool is not empty on either door');
const byInv = native.inventory();
const byHelperInv = mj.control().inventory();
ok(byInv.usage.workers === byHelperInv.usage.workers && byInv.usage.workers === 1,
    'gap1: inventory() usage matches on both doors (workers=1)');
const byPool = JSON.stringify(mj.control().workers().map(w => w.id));
ok(JSON.stringify(native.workers().map(w => w.id)) === byPool,
    'gap1: no worker id drift between the two doors');

/* global context: helper and raw functions must hit the same table */
native.globalSet('gapkey', '1234');
const viaFlat = native.globalGet('gapkey');
const viaHelper = mj.globalContext().get('gapkey');
ok(viaFlat === viaHelper && viaFlat === '1234',  /* a JS string round-trips as a string */
    'gap1: globalContext().get() reads the same table as globalGet()');
/* revoke is fail-closed: a context of ANOTHER runtime (the worker's) cannot
 * be revoked from the caller's runtime, and it must say so, not succeed */
let revokeFailed = false;
try { native.contextRevoke(native.workers()[0].slot, 'REV'); }
catch (e) { revokeFailed = String(e).indexOf('MM_REV') >= 0; }
ok(revokeFailed, 'gap1: contextRevoke stays fail-closed (MM_REV on a foreign runtime)');
native.poolTerminate(base);
ok(mj.control().inventory().usage.workers === 0,
    'gap1: no accumulation -- usage back to 0 after terminate');

/* ---- gap 2: no hard dependency on the mochimulti package -------------- */
ok(mj.multi.poolNew === native.poolNew, 'gap2: multi.poolNew IS the native handle (one module)');
ok(mj.governor === mj.multi, 'gap2: governor alias is the same object as multi');
ok(typeof mj.multiworkers === 'function' && typeof mj.multiio === 'function',
    'gap2: friendly helpers are exported without a mochimulti import');

/* ---- gap 3: the governor's own version is reachable ------------------ */
ok(typeof native.governorVersion === 'function', 'gap3: governorVersion() exported by the merged DLL');
const hostVersion = String(native.version());
const govVersion = String(native.governorVersion());
ok(hostVersion !== govVersion,
    'gap3: host and governor versions are distinct (' + hostVersion + ' vs ' + govVersion + ')');
ok(String(mj.multi.version) === govVersion, 'gap3: multi.version is the governor version');
ok(String(mj.control().version()) === govVersion, 'gap3: control().version() is the governor version');

/* ---- gap 4: one door for both counter families ------------------------ */
const full = mj.fullStats();
ok(full.engine && typeof full.engine.runtimes === 'number', 'gap4: fullStats() carries engine counters');
ok(full.governor && typeof full.governor.usage.workers === 'number', 'gap4: fullStats() carries governor usage');
ok(full.governor.limits.max_workers > 0 && full.governor.violations >= 0, 'gap4: fullStats() carries governor limits');

/* ---- the whole governor still works end-to-end ------------------------ */
const pool = await mj.multiworkers(1, { entry: 'selftest/mochi-multi-worker.js' });
const sent = pool.post({ cmd: 'fact', n: 5, id: 'ss1' });
ok(typeof sent === 'number' || sent === 0 || sent >= 0, 'end-to-end: multiworkers().post() accepted');
const msgs = [];
const deadline = Date.now() + 10000;   /* wide window: 16/16 runs green */
while (msgs.length === 0 && Date.now() < deadline) {
    const batch = await pool.poll(100);
    for (const m of batch) if (m.data && m.data.cmd === 'fact') msgs.push(m);
}
ok(msgs.length > 0, 'end-to-end: a reply came back');
ok(Number(msgs[0].data.result) === 120, 'end-to-end: worker answered fact(5)=120 through the helper pool');
pool.terminate();
ok(mj.control().inventory().usage.workers === 0, 'end-to-end: usage returns to 0 after terminate');

console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;