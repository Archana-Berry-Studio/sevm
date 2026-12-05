const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;
const id = n.mutexNew('probe');
console.log('acquire returns:', n.mutexAcquire(id));
try { n.mutexAcquire(id, 20000); } catch (e) {
  console.log('typeof:', typeof e, '| ctor:', e && e.constructor && e.constructor.name);
  console.log('String():', String(e));
  console.log('JSON   :', JSON.stringify(e));
  try { console.log('props  :', JSON.stringify(Object.getOwnPropertyNames(e))); } catch (x) { console.log('props err'); }
}
