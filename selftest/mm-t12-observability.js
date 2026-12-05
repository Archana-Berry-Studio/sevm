// mm-t12-observability.js — the numbers the governor SHOWS must be true.
//
// Pins three properties that were implemented but never measured:
//
//  1. mutexes()[i].waiters  -- it used to be incremented on every acquire and
//     never decremented, so the surface claimed "3 people are waiting" long
//     after everybody had left. It now returns to 0 on every exit path
//     (won the lock, timed out, or lost the race).
//  2. globalContext().get() memo -- the zero-latency read must not serve a
//     STALE value when the key was changed by another realm (a worker thread
//     inside the same DLL). The version check has to notice that.
//  3. reset() -- must refuse while workers are alive (fail-closed), so it can
//     never zero the accounting of a live pool.
//
// Run: E:/bcf/mochiberry/build_manual/mbjs.exe -m selftest/mm-t12-observability.js
const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}
const lockOf = (id) => n.mutexes().find(m => m.id === id) || {};

/* ---- 1. the waiter counter is honest -------------------------------- */
const id = n.mutexNew('obs');
ok(id > 0, 'mutex created');
n.mutexAcquire(id);
ok(lockOf(id).waiters === 0,
    'a lock nobody waits for reports waiters=0 (was permanently inflated)');
ok(lockOf(id).acquisitions === 1, 'the successful acquire is counted once');
let threw = null;
try { n.mutexAcquire(id, 30000); } catch (e) { threw = String(e.code); }
ok(threw === 'MM_MxLE', 'the contending acquire failed with MM_MxLE');
ok(lockOf(id).waiters === 0,
    'after the contender gave up, waiters is back to 0 (the leak was here)');
ok(lockOf(id).strikes === 1, 'the failed attempt is recorded as a strike');
n.mutexRelease(id);
ok(lockOf(id).held === false, 'the lock is free again');
n.mutexAcquire(id);
ok(lockOf(id).waiters === 0, 're-acquiring a free lock does not inflate waiters');
n.mutexRelease(id);
n.mutexDelete(id);

/* ---- 2. the zero-latency memo must not serve a stale value ---------- */
const gc = mj.globalContext();
gc.set('obskey', 'value-from-main');
ok(gc.get('obskey') === 'value-from-main', 'the main runtime reads its own write');
const v1 = gc.version('obskey');
ok(v1 > 0, 'the key has a version');

/* the worker changes the same key from another realm, same DLL */
const WORKER = 'selftest/mochi-multi-worker-mjs.js';
const base = n.poolNew(1, WORKER, null);
ok(n.workers().length === 1, 'worker started');
n.poolPost(base, 0, JSON.stringify({ cmd: 'global', key: 'obskey', value: 'value-from-worker' }));
let done = false;
const t0 = Date.now() + 10000;
while (!done && Date.now() < t0) {
    for (const m of n.poll(100)) if (m.data && m.data.cmd === 'global') done = true;
}
ok(done, 'the worker wrote the key');
ok(gc.version('obskey') > v1, 'the version moved when the other realm wrote');
ok(gc.get('obskey') === 'value-from-worker',
    'the memo did not serve the stale value after the other realm wrote it');
ok(n.globalGet('obskey') === 'value-from-worker', 'the native side agrees');

/* ---- 3. reset() refuses while a worker is alive --------------------- */
let resetCode = null;
try { n.reset(); } catch (e) { resetCode = String(e.code); }
ok(resetCode === 'MM_WKE', 'reset() refuses with MM_WKE while a worker is alive');
ok(n.workers().length === 1, 'the refused reset did not disturb the live worker');
n.poolTerminate(base);
ok(n.inventory().usage.workers === 0, 'the worker is gone');

console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;