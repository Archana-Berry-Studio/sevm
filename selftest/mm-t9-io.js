// mm-t9-io.js — the non-blocking IO path, measured.
//
// This test exists because of a real defect found by inspection: the io thread
// claimed a job by setting `done = 2`, while every other check in the file
// treats "done != 0" as FINISHED. Two consequences, both measured before the
// fix:
//   * mm_io_run() bailed out on `done` being non-zero, so the job never ran;
//   * mm_io_await() saw "finished" and returned the initial result, i.e.
//     { ok:true, bytes:-1 } with no payload -- a fail-open success.
// The fix separates the claim into its own `claimed` flag and makes
// mm_io_result_json fail closed (ok:true needs done==1 AND bytes>=0 AND no
// error). This test pins both halves.
//
// Run: E:/bcf/mochiberry/build_manual/mbjs.exe -m selftest/mm-t9-io.js
const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;   /* the merged DLL: one door for everything below */

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}

const P = 'E:/tmp/gap-io-t9.bin';
const TXT = 'mochi io round-trip, 190 bytes-ish';
const bytes = TXT.length;

/* ---- blocking mode is the reference -------------------------------- */
n.ioSetMode(0);
const bw = await n.ioWrite(P, TXT);
ok(bw.ok === true && bw.bytes === bytes, 'blocking write: ok with the real byte count');
const br = await n.ioRead(P);
ok(br.ok === true && br.bytes === bytes, 'blocking read: ok with the real byte count');
ok(br.size === bytes && typeof br.base64 === 'string' && br.base64.length > 0,
    'blocking read: payload came back (size + base64)');
const refB64 = br.base64;

/* ---- non-blocking reads must return the SAME payload --------------- */
n.ioSetMode(1);
const handles = [];
for (let i = 0; i < 3; i++) handles.push(n.ioRead(P));
ok(handles.every(h => typeof h === 'number' && h >= 0),
    'nonblocking: three reads submitted concurrently, handles assigned');
const results = [];
for (const h of handles) results.push(await n.ioAwait(h, 5000));
ok(results.every(r => r.ok === true), 'nonblocking await: every job reports ok (not bytes:-1)');
ok(results.every(r => r.bytes === bytes),
    'nonblocking await: every job ran to completion with the real byte count');
ok(results.every(r => r.base64 === refB64),
    'nonblocking await: the payload is identical to the blocking read');

/* ---- non-blocking write then read: full round trip ----------------- */
const h2 = n.ioWrite(P, 'second payload');
const w2 = await n.ioAwait(h2, 5000);
ok(w2.ok === true && w2.bytes === 'second payload'.length, 'nonblocking write completed');
const h3 = n.ioRead(P);
const r3 = await n.ioAwait(h3, 5000);
ok(r3.ok === true && r3.bytes === 'second payload'.length, 'nonblocking read saw what was written');

/* ---- fail closed: a missing file must not look like success -------- */
const missing = await n.ioAwait(n.ioRead('E:/tmp/gap-io-t9-does-not-exist.bin'), 5000);
ok(missing.ok === false && /ENOENT/.test(String(missing.error || '')),
    'fail-closed: a missing file reports ok:false with ENOENT');

/* ---- fail closed: a canceled job ----------------------------------- */
const hc = n.ioRead(P);
const cancelled = n.ioCancel(hc);
ok(cancelled === 1, 'fail-closed: ioCancel marks the job');
let cancelThrew = false, code = '';
try { await n.ioAwait(hc, 2000); }
catch (e) { cancelThrew = true; code = String(e); }
ok(cancelThrew && code.indexOf('MM_IOLE') >= 0, 'fail-closed: awaiting a canceled job throws MM_IOLE');

/* ---- fail closed: a bogus handle is never ok ------------------------ */
let bogusOk = true;
try { await n.ioAwait(9999, 200); } catch (e) { bogusOk = false; }
ok(!bogusOk, 'fail-closed: a bogus handle is rejected, not reported as success');

/* ---- no accumulation ------------------------------------------------ */
n.ioSetMode(0);
ok(n.inventory().usage.ioJobs === 0, 'no accumulation: ioJobs back to 0 after all jobs');

/* ---- the friendly helper round-trips text too ---------------------- */
const io = mj.multiio();
io.setMode('nonblocking');
const text = await io.readText(P);
ok(text.ok === true && text.data === 'second payload',
    'multiio.readText() decodes the payload back into text');

/* ---- parity: the standalone mochimulti module decodes too ---------- */
const mmmod = await import('../node_modules/mochimulti/index.js');
const sio = mmmod.multiio();
sio.setMode('blocking');
const P2 = 'E:/tmp/gap-io-t9-parity.txt';
const sw = await sio.write(P2, 'parity through the standalone module');
ok(sw.ok === true && sw.bytes === 'parity through the standalone module'.length,
    'standalone module: blocking write ok');
sio.setMode('nonblocking');
const st = await sio.readText(P2);
ok(st.ok === true && st.data === 'parity through the standalone module',
    'standalone module: readText() decodes the payload back into text');
const sm = await sio.read('E:/tmp/gap-io-t9-does-not-exist.bin');
ok(sm.ok === false && /ENOENT/.test(String(sm.error || '')),
    'standalone module: fail-closed on a missing file');

n.ioSetMode(0);
console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;