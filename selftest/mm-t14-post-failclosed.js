// mm-t14-post-failclosed.js — poolPost never drops a message silently, and a
// worker stuck inside a callback cannot escape its budget.
//
// Two properties, each pinned on its own pool so the timing is deterministic:
//
//  1. FAIL-CLOSED POST. `mm_worker_post` collapses "revoked / dead / stopping"
//     into -1, and the JS surface used to turn that into a bare 0 -- the
//     message was discarded and the caller had no way to find out. Now a post
//     to a worker that exists but has been revoked throws MM_REV with the
//     reason, and a post to a worker whose slot is gone throws MM_REV as well.
//
//  2. WATCHDOG ESCALATION. A worker spinning inside ONE long callback never
//     reaches the dispatch loop, so a cooperative stop cannot reach it either.
//     Past worker_timeout_ms + kill_grace_ms the watchdog must hard-kill it,
//     count the kill, and give the slot back (no accumulation).
//
// Run: E:/bcf/mochiberry/build_manual/mbjs.exe -m selftest/mm-t14-post-failclosed.js
const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}

const WORKER = 'selftest/mm-slow-worker-mjs.js';
const waitOnline = (pool) => {
    const t = Date.now() + 6000;
    while (Date.now() < t) {
        for (const m of n.poll(100)) if (m.data && m.data.__mm_event === 'online') return true;
    }
    return false;
};
const baseA = n.poolNew(1, WORKER, null);
ok(n.workers().length === 1, 'worker started');
ok(waitOnline(baseA), 'the worker came online');

/* a normal post is accepted */
ok(n.poolPost(baseA, 0, JSON.stringify({ cmd: 'fact', n: 4, id: 'ok1' })) === 1,
    'a post to a live worker returns 1');

/* put the worker into a long callback, then ask it to die */
n.poolPost(baseA, 0, JSON.stringify({ cmd: 'spin', ms: 4000, id: 'spinA' }));
const spinStart = Date.now() + 3500;
while (Date.now() < spinStart) { for (const m of n.poll(50)) void m; }
const killResult = n.workerKill(baseA);
ok(killResult === 1 || killResult === 0, 'the kill request was accepted (cooperative, not yet dead)');

/* the slot still exists (the worker is still inside its callback) and it has
 * been revoked -- posting here used to return a silent 0 */
let revokedErr = null;
try { n.poolPost(baseA, 0, JSON.stringify({ cmd: 'fact', n: 3, id: 'postA' })); }
catch (e) { revokedErr = String(e.code) + ' | ' + String(e.message); }
ok(revokedErr !== null, 'a post to a stopping worker does NOT return silently');
ok(revokedErr && revokedErr.indexOf('MM_REV') >= 0,
    'the refusal names the code: "' + (revokedErr || '') + '"');

/* out of range / nonexistent worker stays fail-closed too */
let missingErr = null;
try { n.poolPost(baseA, 7, JSON.stringify({ cmd: 'fact', n: 3, id: 'postB' })); }
catch (e) { missingErr = String(e.code); }
ok(missingErr === 'MM_REV', 'a post to a nonexistent worker index throws MM_REV');

/* once the callback ends, the worker notices the stop flag between
 * dispatches and exits on its own -- the slot must come back */
let t1 = Date.now() + 12000, goneA = false;
while (Date.now() < t1) {
    if (n.inventory().usage.workers === 0) { goneA = true; break; }
    n.poll(100);
}
ok(goneA, 'no accumulation: the cooperative worker gives its slot back');

/* ---- 2. a stuck worker cannot escape its budget ---------------------- */
const baseB = n.poolNew(1, WORKER, null);
ok(waitOnline(baseB), 'the second worker came online');
n.poolPost(baseB, 0, JSON.stringify({ cmd: 'spin', ms: 9000, id: 'spinB' }));
n.setLimits({ workerTimeoutMs: 2000, killGraceMs: 2000 });
let watchdogKills = 0, hardAtStart = n.inventory().hardKills, escalated = false;
let t2 = Date.now() + 16000;
while (Date.now() < t2) {
    watchdogKills += n.watchdog(2000) || 0;
    n.poll(50);
    if (n.inventory().usage.workers === 0 && watchdogKills >= 1) { escalated = true; break; }
}
ok(watchdogKills >= 1, 'the watchdog marked and killed the stuck worker (' + watchdogKills + ')');
ok(n.inventory().hardKills > hardAtStart,
    'the kill was a HARD kill (' + (n.inventory().hardKills - hardAtStart) + ')');
ok(escalated, 'no accumulation: the escalated worker gives its slot back');

console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;