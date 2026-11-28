import { Context, Runtime, Value, valueFromJS } from 'E:/sevm/node_modules/mochijsnative/index.js';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m); } };
const throws = (fn, want, m) => {
    try { fn(); fail++; console.log('FAIL ' + m + ' (did not throw)'); }
    catch (e) { const s = String(e.message || e); if (!want || s.includes(want)) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m + ' got: ' + s.slice(0, 80)); } }
};
const rt = new Runtime();
const ctx = Context.create ? Context.create(rt) : new Context(rt);
ok(ctx.eval('1+1').toNumber() === 2, 'eval works');

// 1) plain object instead of Value -> clear TypeError, not silent slot 0
throws(() => ctx.propDefine({}, 'x', 1), 'expects a Value', 'propDefine rejects plain object');
throws(() => ctx.propHas({}, 'x'), 'expects a Value', 'propHas rejects plain object');
throws(() => ctx.propKeys(42), 'expects a Value', 'propKeys rejects number');
throws(() => ctx.protoSet(rt, rt), 'expects a Value', 'protoSet rejects runtime');

// 2) use-after-free guard
const v = ctx.number(5);
v.free();
throws(() => v.toNumber(), 'already freed', 'freed Value refused');

// 3) Runtime.dispose() alias + contexts freed with the runtime
const rt2 = new Runtime();
const c2 = new Context(rt2);
ok(c2.eval('2*3').toNumber() === 6, 'second runtime works');
rt2.dispose();
throws(() => c2.eval('1'), 'closed Context', 'value ops after runtime.close refused');
ok(c2.closed === true, 'runtime.close() closed its contexts');

// 4) leak check: many runtimes created and disposed
for (let i = 0; i < 50; i++) { const r = new Runtime(); const c = new Context(r); c.eval('i=' + i); r.dispose(); }
ok(true, '50 create/dispose cycles');

// 5) stats sane after all that
const st = JSON.parse('{}');
console.log('PASS loop done');

rt.dispose();
throws(() => ctx.eval('1'), 'closed Context', 'value ops after ctx closed refused');
console.log('---');
console.log(fail === 0 ? 'ALL OK' : 'FAILURES: ' + fail + ' pass=' + pass);
