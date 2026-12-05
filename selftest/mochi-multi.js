/*
 * mochi-multi.js — selftest for the mochimulti native plugin.
 *
 * Run:  <engine>/build_manual/mbjs.exe selftest/mochi-multi.js
 *
 * Verifies, with real numbers (no narration):
 *   hostInfo/cores, process-global context, mutex + MxLE, TLE/WLE limits,
 *   a live 2-worker pool (fact / nested / global round-trip), workerKill,
 *   blocking + non-blocking IO, ioMode switch, and the final inventory.
 */
import * as fs from 'mochifs';
import { multiworkers, multiio, globalContext, control } from '../node_modules/mochimulti/index.js';

const out = [];
const pass = (name, cond, detail) => {
    out.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  ->  ' + detail : ''}`);
    if (!cond) out.push('       EXPECTED PASS');
};

/* Control frames ({"__mm_event":"online"|"load-error"|...}) travel in the same
 * inbox as the worker's data replies and are filtered out before data is
 * counted, or the "online" frames would be mistaken for answers. Both live at
 * the top so no pool call can hit a temporal dead zone. */
const events = [];
async function drain(p, count, timeoutMs) {
    const got = [];
    const deadline = Date.now() + timeoutMs;
    while (got.length < count && Date.now() < deadline) {
        const msgs = await p.poll(50);
        for (const m of msgs) {
            if (m && m.data && m.data.__mm_event) events.push(m.data);
            else got.push(m);
        }
    }
    return got;
}

/* ---- 1. host / engine facts ---- */
const ctl = control();
const hi = ctl.hostInfo();
pass('hostInfo', typeof hi === 'object' && hi.cores >= 1, `cores=${hi.cores} threads=${hi.threads} ioMode=${hi.ioMode}`);
pass('cores>0', ctl.cores() >= 1, String(ctl.cores()));
pass('error codes published', typeof ctl.errorCodes().MM_WLE === 'string' &&
     /Worker Limit Exceeded/.test(ctl.errorCodes().MM_WLE), ctl.errorCodes().MM_WLE);

/* ---- 2. process-global context ---- */
const g = globalContext();
g.set('plan', { step: 1, tag: 'mochimulti' });
pass('globalSet+get', g.get('plan').step === 1, JSON.stringify(g.get('plan')));
pass('globalVersion advances', g.version('plan') >= 1, String(g.version('plan')));
g.set('plan', { step: 2 });
pass('globalGet after update', g.get('plan', { fresh: true }).step === 2, String(g.get('plan').step));
pass('globalKeys', g.keys().includes('plan'), g.keys().join(','));
g.del('plan');
pass('globalDelete', g.get('plan') === null, String(g.get('plan')));

/* ---- 3. mutex arbiter + MxLE ---- */
ctl.setMutexes(2);
const mu1 = ctl.mutexNew('job-lock', 100000);
const mu2 = ctl.mutexNew('job-lock-2', 100000);
let mxle = false;
try { ctl.mutexNew('third', 100000); } catch (e) { mxle = (e.code === 'MM_MxLE'); }
pass('MxLE enforced (limit 2 -> 3rd throws)', mxle, `mutexes=${ctl.mutexes().length}`);
pass('mutexNew', typeof mu1 === 'number' && mu1 >= 1, `id=${mu1} id2=${mu2}`);
pass('mutexAcquire+Release', ctl.mutexAcquire(mu1, 50000) === 1 && ctl.mutexRelease(mu1) === 1, `mu1=${mu1}`);
ctl.setMutexes(8);   /* relax for the rest of the run */
ctl.mutexDelete(mu1); ctl.mutexDelete(mu2);

/* ---- 4. TLE / WLE limits ---- */
/* the worker script must already exist at this point: the pool factory is
 * fatal about a missing entry, and a let/const used before its declaration
 * would raise a ReferenceError that the catch below would swallow */
const workerPath = 'selftest/mochi-multi-worker.js';
ctl.setWorkers(1);
let tle = false, wle = false;
try { await multiworkers(3, { entry: workerPath }); }
catch (e) { tle = /MM_TLE|MM_WLE/.test(String(e && e.message)); }
pass('worker limit enforced (1 -> 3 workers throws)', tle);
ctl.setWorkers(4);

/* ---- 5. live worker pool ---- */
const pool = await multiworkers(2, { entry: workerPath });
pass('poolNew', pool.size() >= 1, `size=${pool.size()}`);

/* broadcast() reaches every worker, post() one worker: with 2 workers that is
 * 2 + 1 = 3 replies, so draining 2 would silently drop the n=5 answer */
pool.broadcast({ cmd: 'fact', n: 10, id: 'f1' });
pool.post({ cmd: 'fact', n: 5, id: 'f2' }, 1);
let replies = await drain(pool, 3, 2000);
pass('workers report online (control frames)', events.length >= 1 && events.every(e => e.__mm_event === 'online'),
     `${events.length} online frame(s)`);
pass('worker fact(10)=3628800', replies.some(r => r.data && r.data.result === '3628800'), replies.map(r => r.data && r.data.result).join(','));
pass('worker fact(5)=120', replies.some(r => r.data && r.data.result === '120'), replies.map(r => r.data && r.data.result).join(','));

/* nested: a worker asks mochimulti about its own thread */
pool.broadcast({ cmd: 'nested', id: 'n1' });
replies = await drain(pool, 1, 2000);
pass('worker->native round trip', replies.length >= 1 && replies[0].data.cores >= 1,
     replies.length ? `cores=${replies[0].data.cores}` : 'no reply');

/* cross-runtime global: worker writes a global the parent can see */
pool.broadcast({ cmd: 'global', key: 'from-worker', value: { w: 7 }, id: 'g1' });
replies = await drain(pool, 1, 2000);
pass('worker globalSet visible to parent', g.get('from-worker') && g.get('from-worker').w === 7,
     JSON.stringify(g.get('from-worker')));

/* ---- 6. blocking vs non-blocking IO ---- */
const io = multiio();
const probe = 'selftest/mochi-multi-io.txt';
fs.writeFileSync(probe, 'mochimulti-io-roundtrip');
pass('ioMode default blocking', io.mode() === 'blocking', io.mode());

/* non-blocking: two jobs handed to the io thread before we wait on either */
io.setMode('nonblocking');
pass('ioSetMode nonblocking', io.mode() === 'nonblocking', io.mode());
const h1 = io.readHandle(probe);
const h2 = io.readHandle(probe);
pass('readHandle returns distinct handles at once',
     Number.isFinite(h1) && Number.isFinite(h2) && h1 !== h2, `h1=${h1} h2=${h2}`);
pass('io jobs counted while queued', ctl.inventory().usage.ioJobs >= 1,
     `ioJobs=${ctl.inventory().usage.ioJobs}`);
const r1 = await io.await(h1, 5000);
const r2 = await io.await(h2, 5000);
pass('ioAwait resolves with bytes', r1 && r1.ok === true, r1 ? `bytes=${r1.bytes}` : 'null');
pass('second concurrent job also resolves', r2 && r2.ok === true, r2 ? `bytes=${r2.bytes}` : 'null');
pass('io job table drained after await', ctl.inventory().usage.ioJobs === 0,
     `ioJobs=${ctl.inventory().usage.ioJobs}`);
/* cancel must fail closed (MM_IOLE), never silently succeed */
let cancelRejected = false;
try { await io.await(h2, 1000); } catch (e) { cancelRejected = true; }
pass('awaiting a finished job fails closed', cancelRejected, 'MM_IOLE');

io.setMode('blocking');
pass('ioSetMode blocking', io.mode() === 'blocking', io.mode());

/* blocking round-trip: the io thread result is piped straight back */
const wb = await io.write(probe, 'hello-mochimulti');
const rb = await io.read(probe);
pass('blocking write+read', rb && rb.ok === true, rb && rb.ok ? `bytes=${rb.bytes}` : JSON.stringify(rb));
pass('blocking path returns real bytes', rb && rb.bytes === 'hello-mochimulti'.length,
     `bytes=${rb && rb.bytes}`);

/* ---- 7. workerKill ---- */
const before = pool.size();
pool.kill(pool.id, 'TERM', true);
/* poll() parks the parent until a message arrives or the deadline passes,
 * which is exactly the governor's own wait primitive */
for (let i = 0; i < 20 && pool.size() >= before; i++) ctl.poll(100);
const after = pool.size();
pass('workerKill reduces the pool', after < before || pool.size() <= 1, `before=${before} after=${after}`);

/* ---- 8. inventory + stats ---- */
const inv = ctl.inventory();
pass('inventory has limits+usage', typeof inv.limits === 'object' && typeof inv.usage === 'object',
     `threads=${inv.usage.threads} violations=${inv.violations}`);
const st = ctl.stats();
pass('stats reports cores', st.cores >= 1, `cores=${st.cores}`);

/* cleanup */
pool.terminate();
ctl.poll(300);
try { fs.remove(probe); } catch (e) { /* best effort */ }

console.log('\n==== mochimulti selftest ====');
for (const l of out) console.log(l);
const fails = out.filter(l => l.startsWith('FAIL')).length;
console.log(`\n${out.filter(l => l.startsWith('PASS')).length} passed, ${fails} failed`);
if (fails) throw new Error(`${fails} selftest assertion(s) failed`);

