// mm-t13-global-ttl.js — globalSet's ttlMs is real now, and expiry is visible
// everywhere (get, version memo, keys, inventory).
//
// Regression pin: the export used to declare arity 2, so the ttlMs the JS
// wrapper passed was silently dropped and every key lived forever. Now the
// third argument (milliseconds) is stored as an expiry timestamp and an
// expired key is reaped on read, counting as absent everywhere.
//
// Run: E:/bcf/mochiberry/build_manual/mbjs.exe -m selftest/mm-t13-global-ttl.js
const mj = await import('../node_modules/mochijsnative/index.js');
const n = mj.nativeHandle;
const gc = mj.globalContext();

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* string values round-trip as strings now (quoted JSON literal in the store) */
gc.set('strkey', 'hello world 42');
ok(n.globalGet('strkey') === 'hello world 42',
    'a string value round-trips through globalSet -> globalGet as the same string');
ok(gc.get('strkey') === 'hello world 42', 'the helper sees the same string');

/* a permanent key */
gc.set('permkey', 'stay');

/* a key with a 400 ms TTL */
gc.set('ttlkey', 'temp', 400);
ok(n.globalGet('ttlkey') === 'temp', 'right after set, the TTL key is readable');
ok(gc.get('ttlkey') === 'temp', 'the memoized read also returns it');
ok(n.globalKeys().includes('ttlkey'), 'the key is listed while alive');

await sleep(650);

ok(n.globalGet('ttlkey') === null, 'after the TTL the native get returns null');
ok(gc.get('ttlkey') === null, 'the memo does not resurrect the expired value');
ok(!n.globalKeys().includes('ttlkey'), 'an expired key is gone from globalKeys()');
const inv = n.inventory();
ok(!JSON.stringify(inv.globals || []).includes('ttlkey'),
    'an expired key is gone from inventory().globals');
ok(gc.get('permkey') === 'stay', 'a key without a TTL survives the same wait');
ok(n.globalGet('strkey') === 'hello world 42', 'the plain string key also survives');

console.log('\r\n--- ' + pass + ' passed, ' + fail + ' failed ---');
if (fail) process.exitCode = 1;