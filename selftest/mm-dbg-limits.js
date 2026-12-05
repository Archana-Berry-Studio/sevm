const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;
const before = n.limits();
console.log('defaults:', JSON.stringify(before));
const tries = [
  { label: 'maxWorkers:-5', o: { maxWorkers: -5 }, want: 'throw' },
  { label: 'maxWorkers:0',  o: { maxWorkers: 0 } },
  { label: 'maxMutexes:-1', o: { maxMutexes: -1 }, want: 'throw' },
  { label: 'boguskey',     o: { bogusKey: 999 }, want: 'throw' },
  { label: 'workerTimeoutMs:NaN', o: { workerTimeoutMs: NaN }, want: 'throw' },
  { label: 'string',       o: { maxWorkers: 'lots' }, want: 'throw' },
  { label: 'enabled:false', o: { enabled: false }, want: 'throw' },
  { label: 'enabled:true', o: { enabled: true }, want: 'accept' }
];
let bad = 0;
for (const t of tries) {
  try {
    n.setLimits(t.o);
    const l = n.limits();
    const got = 'accept';
    if (got !== (t.want || 'accept')) bad++;
    console.log(t.label, '=> accepted; now maxWorkers=' + l.max_workers + ' maxMutexes=' + l.max_mutexes + ' enabled=' + l.enabled + (got === t.want ? '' : ' [WRONG]'));
  } catch (e) {
    const got = 'throw';
    if (got !== (t.want || 'accept')) bad++;
    console.log(t.label, '=> threw', String(e.message || e) + (got === t.want ? '' : ' [WRONG]'));
  }
}
console.log(bad === 0 ? 'PROBE OK (strict semantics)' : 'PROBE MISMATCH (' + bad + ')');
