const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;
const id = n.mutexNew('probe');
console.log('acquire:', n.mutexAcquire(id));
console.log('inv after acquire:', JSON.stringify(n.inventory().mutexes));
try { n.mutexAcquire(id, 20000); } catch(e){ console.log('2nd acquire threw', String(e)); }
console.log('inv after failed 2nd:', JSON.stringify(n.inventory().mutexes));
n.mutexRelease(id);
console.log('inv after release:', JSON.stringify(n.inventory().mutexes));
n.mutexDelete(id);
console.log('inv after delete:', JSON.stringify(n.inventory().mutexes));
console.log('usage:', JSON.stringify(n.inventory().usage));
