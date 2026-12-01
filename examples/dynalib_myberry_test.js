/*
 * examples/dynalib_myberry_test.js
 *
 *   Contoh lengkap paketan dynalib + myberry_test.dll:
 *   - mode modul (dlopen-style): daftar export, base
 *   - mode langsung: satu call per ABI (i32, i64/BigInt, u64/BigInt, f64, ptr)
 *   - string lewat pointer: greet() -> ptr, lalu baca ulang char per char
 *
 * Jalankan (dari mana saja):
 *   E:/bcf/mochiberry/build_manual/mbjs.exe -m E:/sevm/examples/dynalib_myberry_test.js
 *
 * Sumber DLL: native/myberry_test.c
 * Build:      gcc -shared -O2 -std=gnu11 \
 *               -o mochi_modules/myberry_test/lib/myberry_test_x86_64.dll \
 *               native/myberry_test.c
 */
import { dynalib } from '../node_modules/dynalib/index.js';

const DLL = 'E:/sevm/mochi_modules/myberry_test/lib/myberry_test_x86_64.dll';

let pass = 0;
function ok(cond, what) {
    if (!cond) throw new Error('FAIL: ' + what);
    pass++;
    console.log('  PASS  ' + what);
}
console.log('== myberry_test.dll via dynalib ==\n');

/* ---------- 1. mode modul (dlopen-style) ---------- */
console.log('-- modul --');
const mod = dynalib(DLL, null, null);
ok(mod.base > 0, 'mod.base adalah alamat ter-ASLR (0x' + mod.base.toString(16) + ')');
const names = mod.exports().map((e) => e.name).sort();
console.log('  export: ' + names.join(', '));
ok(names.length === 11, '11 export terbaca dari tabel export PE');
ok(names.includes('myberry_add') && names.includes('myberry_greet'),
   'export myberry_add + myberry_greet ada');
mod.close();
ok(true, 'mod.close() bersih');

/* ---------- 2. ABI matrix ---------- */
console.log('\n-- satu ABI per panggilan --');

/* i32(i32,i32) */
const add = dynalib(DLL, 0, 'myberry_add', 'i32(i32,i32)');
ok(add.call(2, 3) === 5, 'myberry_add(2,3) = 5  [i32(i32,i32)]');
ok(add.call(-7, 7) === 0, 'myberry_add(-7,7) = 0');
console.log('  call(40,2) = ' + add.call(40, 2) + '   ptr=0x' + add.ptr.toString(16) +
            ' offset=' + add.offset + '\n  abi=' + add.abi);
add.close();

/* i64(i32) → BigInt */
const fib = dynalib(DLL, 0, 'myberry_fib', 'i64(i32)');
const f50 = fib.call(50);
ok(typeof f50 === 'bigint', 'myberry_fib(50) kembali sebagai BigInt');
ok(f50 === 12586269025n, 'myberry_fib(50) = 12586269025 n (presisi 64-bit penuh)');
ok(fib.call(90) === 2880067194370816120n, 'myberry_fib(90) = 2880067194370816120 (penuh, bukan pembulatan ganda)');
fib.close();

/* u64(u64) → BigInt, di atas 2^53 */
const mix = dynalib(DLL, 0, 'myberry_mix64', 'u64(u64)');
const mixed = mix.call(0xFFFFFFFFFFFFFFFn);
ok(typeof mixed === 'bigint', 'myberry_mix64 kembali sebagai BigInt (u64)');
ok(mixed === 0xc4d594b6501d9807n, 'myberry_mix64(0xFFFFFFFFFFFFFFF) = 0xc4d594b6501d9807');
ok(mix.call(0) === 0x9E3779B97F4A7C15n, 'myberry_mix64(0) = 0x9E3779B97F4A7C15 (entri x=0)');
const m1 = mix.call(1);
ok(typeof m1 === 'bigint', 'mix64(1) juga BigInt');
ok(m1 === mix.call(1), 'mix64 deterministik (panggilan berulang sama)');
ok(mix.call(1) !== mix.call(2), 'mix64(1) != mix64(2) (bukan fungsi konstan)');
mix.close();

/* f64(f64,f64) */
const fmul = dynalib(DLL, 0, 'myberry_fmul', 'f64(f64,f64)');
ok(fmul.call(1.5, 4) === 6, 'myberry_fmul(1.5,4) = 6  [f64(f64,f64)]');
fmul.close();

/* f64(f64,f64,f64) — tiga arg float */
const fsum3 = dynalib(DLL, 0, 'myberry_fsum3', 'f64(f64,f64,f64)');
ok(fsum3.call(1.5, 2.25, 0.25) === 4, 'myberry_fsum3(1.5,2.25,0.25) = 4');
fsum3.close();

/* ---------- 3. string lewat pointer ---------- */
console.log('\n-- string (pointer) --');
/* ptr(ptr): terima C-string, balikin pointer ke buffer statis */
const greet = dynalib(DLL, 0, 'myberry_greet', 'ptr(ptr)');
const buf = greet.call('BerryBot');
ok(buf > 0, 'myberry_greet("BerryBot") -> ptr 0x' + buf.toString(16));

/* ptr() */
const ver = dynalib(DLL, 0, 'myberry_version', 'ptr()').call();
ok(ver > 0, 'myberry_version() -> ptr 0x' + ver.toString(16));

/* i32(ptr) + i32(ptr,i32): baca string tanpa API baca-memori */
const strlen = dynalib(DLL, 0, 'myberry_strlen', 'i32(ptr)');
const charAt = dynalib(DLL, 0, 'myberry_char_at', 'i32(ptr,i32)');
readCStr(charAt, strlen, buf, '  greet  = ');
readCStr(charAt, strlen, ver, '  version= ');
const greetTxt = 'halo, BerryBot! (dipanggil via dynalib)';
ok(strlen.call(buf) === greetTxt.length,
   'panjang greet = ' + greetTxt.length + ' (selaras dengan string yang terbaca)');

/* i32(ptr): arg string, return int */
const upper = dynalib(DLL, 0, 'myberry_count_upper', 'i32(ptr)');
const str1 = 'HeLLo DYNALIB';
const want1 = str1.split('').filter((c) => c >= 'A' && c <= 'Z').length;
ok(upper.call(str1) === want1,
   'myberry_count_upper(' + JSON.stringify(str1) + ') = ' + want1 + '  [arg string dipin dgn benar]');
ok(upper.call('') === 0, 'myberry_count_upper("") = 0');
const str2 = 'AbCdEfGhIjKlMnOpQrStUvWxYz';
const want2 = str2.split('').filter((c) => c >= 'A' && c <= 'Z').length;
for (let i = 0; i < 40; i++) upper.call(str2);
ok(upper.call(str2) === want2,
   'arg string tetap benar setelah 40 panggilan (daftar pin digilir, bukan bocor)');
strlen.close();
charAt.close();
greet.close();

/* ---------- 4. pesan error ---------- */
console.log('\n-- error message --');
try {
    dynalib('E:/sevm/mochi_modules/myberry_test/lib/tidak_ada.dll', 0, 'x', 'i32()');
    throw new Error('harusnya gagal membuka DLL yang tidak ada');
} catch (e) {
    console.log('  ' + e.message);
    ok(e.message.includes('LoadLibrary failed'), 'pesan error terbaca (bukan sampah UTF-16)');
}

console.log('\n== ' + pass + ' check PASS ==');
console.log('---');
console.log('ALL OK');

/* helper: rekonstruksi C-string dari pointer, satu char per panggilan */
function readCStr(charAt, strlen, ptr, label) {
    const n = strlen.call(ptr);
    if (n < 0) { console.log(label + '(null pointer)'); return; }
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(charAt.call(ptr, i));
    console.log(label + JSON.stringify(s));
}