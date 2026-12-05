// The app-developer path: a plain ESM import, no loadNative, no wrapper.
import * as mm from 'mochimulti';
console.log("keys:", Object.keys(mm).join(","));

mm.globalSet('import-probe', { via: 'esm' });
console.log('globalGet:', JSON.stringify(mm.globalGet('import-probe')));
const pool = mm.poolNew(1, 'selftest/mochi-multi-worker.js', null);
mm.poolPost(pool, 0, JSON.stringify({ cmd: 'fact', n: 5, id: 'esm1' }));
for (let i = 0; i < 20; i++) {
  const msgs = mm.poll(200);
  for (const m of msgs) {
    if (m.data && m.data.cmd === 'fact') { console.log('worker answer:', m.data.result); i = 99; }
  }
}
mm.poolTerminate(pool);
console.log('ESM IMPORT OK');
