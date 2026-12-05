// mm-t11-mutex-time.js — the mutex time limit is enforced at its real scale.
//
// Regression pin for the unit bug in mm_mutex_acquire: the deadline was
// computed as now_us + limit*1000 even though BOTH the limit (time_limit_us /
// the timeoutUs argument) and mm_now_us() are microseconds. A mutex with
// lock_time_limit_us = 250000 (0.25 s) therefore blocked a caller for 250 s
// instead of 0.25 s — 1000x too lax, which is exactly the "as tight as an OS
// controller" property this governor is supposed to have.
//
// Run: E:/bcf/mochiberry/build_manual/mbjs.exe -m selftest/mm-t11-mutex-time.js
const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}

const MS = 'MM_MxLE';

/* ---- 1. explicit timeoutUs argument, 50 ms ------------------------- */
const a = n.mutexNew('t11a', 50000);
ok(a > 0, 'mutexA created with a 50 ms time limit');
ok(n.mutexAcquire(a) === 1, 'mutexA acquired by the caller');
let t = Date.now(), code = null;
try { n.mutexAcquire(a, 50000); } catch (e) { code = String(e.code); }
let elapsed = Date.now() - t;
ok(code === MS, 'second acquire on the held mutex fails with MM_MxLE (got "' + code + '")');
ok(elapsed >= 20 && elapsed <= 500,
    'the wait was at the 50 ms scale, not 50 s (elapsed=' + elapsed + ' ms)');
n.mutexRelease(a);

/* ---- 2. the configured lock_time_limit_us (setLimits) path --------- */
n.setLimits({ lockTimeLimitUs: 60000 });
const b = n.mutexNew('t11b');
ok(b > 0, 'mutexB created under the 60 ms governor limit');
n.mutexAcquire(b);
t = Date.now(); code = null;
try { n.mutexAcquire(b); } catch (e) { code = String(e.code); }
elapsed = Date.now() - t;
ok(code === MS, 'governor-limit acquire fails with MM_MxLE (got "' + code + '")');
ok(elapsed >= 20 && elapsed <= 500,
    'the governor limit is enforced at the 60 ms scale (elapsed=' + elapsed + ' ms)');
n.mutexRelease(b);
n.mutexDelete(b);
n.mutexDelete(a);

/* ---- 3. the governor still counts the locks it holds ---------------- */
ok(n.inventory().usage.mutexes === 0, 'no accumulation: mutexes back to 0');

console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;