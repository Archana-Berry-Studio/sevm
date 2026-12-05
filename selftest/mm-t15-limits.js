// mm-t15-setlimits-strict.js — a governor limit is a safety valve: a typo must
// never be swallowed. The strict wrapper rejects unknown keys, non-finite
// values and enabled:false; the native side validates values on its own too.
const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}
const ctrl = mj.control();
const before = ctrl.limits();
const orig = before.max_workers;

/* unknown key rejected */
try { n.setLimits({ maxWorker: 1 }); ok(false, 'unknown key silently accepted'); }
catch (e) { ok(true, 'native: unknown key throws (' + String(e.message || e).slice(0, 40) + ')'); }
try { ctrl.setLimits({ maxWorker: 1 }); ok(false, 'JS: unknown key silently accepted'); }
catch (e) { ok(true, 'JS: unknown key throws'); }

/* non-finite and negative values rejected */
for (const [label, v] of [['NaN', NaN], ['Infinity', Infinity], ['-1', -1], ['string', 'lots']]) {
    try { ctrl.setLimits({ maxWorkers: v }); ok(false, label + ' accepted'); }
    catch (e) { ok(true, label + ' rejected'); }
}

/* enabled:false rejected — the governor may not be disabled at runtime */
try { ctrl.setLimits({ enabled: false }); ok(false, 'enabled:false accepted by the JS door'); }
catch (e) { ok(true, 'JS: enabled:false rejected'); }
try { n.setLimits({ enabled: false }); ok(false, 'enabled:false accepted by the native door'); }
catch (e) { ok(true, 'native: enabled:false rejected'); }
ok(ctrl.limits().enabled === true, 'the governor is still enabled afterwards');

/* legitimate values round-trip */
ctrl.setLimits({ maxWorkers: orig, maxMutexes: before.max_mutexes });
ok(ctrl.limits().max_workers === orig, 'a sane value round-trips');

/* 0 is a legal (fail-closed) lockdown: poolNew must refuse */
ctrl.setLimits({ maxWorkers: 0 });
let refused = false;
try { n.poolNew(1, 'selftest/mm-slow-worker-mjs.js', null); } catch (e) { refused = /MM_WLE/.test(String(e.code || e.message)); }
ok(refused, 'maxWorkers:0 refuses a new pool with MM_WLE');
ctrl.setLimits({ maxWorkers: orig });
ok(ctrl.limits().max_workers === orig, 'limits restored');

console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;
