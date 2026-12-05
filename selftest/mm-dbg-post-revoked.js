const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;
const base = n.poolNew(1, 'selftest/mochi-multi-worker-mjs.js', null);
let online=false, t0=Date.now();
while(!online && Date.now()-t0<3000){ for(const m of n.poll(100)) if(m.data&&m.data.__mm_event==='online') online=true; }
console.log('online:', online);
n.workerKill(base, 'WKE');
console.log('after kill, workers():', JSON.stringify(n.workers()));
try {
  const r = n.poolPost(base, 0, JSON.stringify({ cmd:'fact', n:5, id:'x' }));
  console.log('poolPost to killed worker returned:', r, '(NO THROW)');
} catch (e) { console.log('poolPost threw:', String(e)); }
