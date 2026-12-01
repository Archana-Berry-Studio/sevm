/*
 * native/myberry_test.c — a small, dependency-free DLL that exercises the
 * dynalib bridge (node_modules/dynalib + mochinode_dynalib.dll + libdynalib).
 *
 * It is deliberately plain C with no runtime deps, so it can be built with
 * one gcc command and loaded by dynalib from anywhere.
 *
 * Build (from E:/sevm):
 *   gcc -shared -O2 -std=gnu11 -o mochi_modules/myberry_test/lib/myberry_test_x86_64.dll native/myberry_test.c
 *
 * Every export uses a different ABI shape so the demo covers the whole
 * dynalib marshal matrix: i32 / i64 / u64 / f64 / ptr returns, and
 * string (ptr) / int / float / bigint arguments.
 */
#include <stdint.h>
#include <string.h>
#include <stdio.h>

#if defined(_WIN32)
#  define MBT_EXPORT __declspec(dllexport)
#else
#  define MBT_EXPORT __attribute__((visibility("default")))
#endif

/* i32(i32,i32) — the basic integer call. */
MBT_EXPORT int32_t myberry_add(int32_t a, int32_t b) { return a + b; }

/* i64(i32) — big-int return, exercises the i64->BigInt marshal. */
MBT_EXPORT int64_t myberry_fib(int32_t n) {
    if (n <= 0) return 0;
    if (n == 1) return 1;
    int64_t a = 0, b = 1;
    for (int32_t i = 2; i <= n; i++) { int64_t t = a + b; a = b; b = t; }
    return b;
}

/* f64(f64,f64) — float args + float return. */
MBT_EXPORT double myberry_fmul(double a, double b) { return a * b; }

/* f64(f64,f64,f64) — three float args (exercises the float stack slots). */
MBT_EXPORT double myberry_fsum3(double a, double b, double c) { return a + b + c; }

/* u64(u64) — full 64-bit BigInt round trip (xorshift64* style mixer). */
MBT_EXPORT uint64_t myberry_mix64(uint64_t x) {
    if (x == 0) return 0x9E3779B97F4A7C15ULL;
    x ^= x >> 30; x *= 0xBF58476D1CE4E5B9ULL;
    x ^= x >> 27; x *= 0x94D049BB133111EBULL;
    x ^= x >> 31;
    return x;
}

/* ptr() — pointer to a static version string (read it back with
 * myberry_char_at / myberry_strlen; dynalib has no memory-read primitive). */
MBT_EXPORT const char *myberry_version(void) { return "myberry_test 0.1.0"; }

/* ptr(ptr) — takes a C string, returns a pointer to a static greeting.
 * The string is built once and kept static so the pointer stays valid. */
MBT_EXPORT const char *myberry_greet(const char *name) {
    static char buf[256];
    snprintf(buf, sizeof buf, "halo, %s! (dipanggil via dynalib)",
             (name && *name) ? name : "dunia");
    return buf;
}

/* i32(ptr) — string length at the given pointer (proves a string arg got
 * there and lets the demo measure a returned string). */
MBT_EXPORT int32_t myberry_strlen(const char *s) {
    if (!s) return -1;
    return (int32_t)strlen(s);
}

/* i32(ptr,i32) — i-th char code of a C string, -1 when out of range.
 * With this the demo can reconstruct a returned string char by char
 * without any dynalib memory-read API. */
MBT_EXPORT int32_t myberry_char_at(const char *s, int32_t i) {
    if (!s || i < 0) return -1;
    size_t n = strlen(s);
    if ((size_t)i >= n) return -1;
    return (unsigned char)s[i];
}

/* i32(ptr) — count uppercase ASCII letters (string arg, int return). */
MBT_EXPORT int32_t myberry_count_upper(const char *s) {
    if (!s) return 0;
    int32_t c = 0;
    for (; *s; s++) if (*s >= 'A' && *s <= 'Z') c++;
    return c;
}

/* i32(ptr,i32) — read a run of int32 values the caller placed in memory
 * (exercises an out-pointer argument; pair with a future myberry_alloc if
 * the bridge grows a memory API). */
MBT_EXPORT int32_t myberry_sum_ints(const int32_t *arr, int32_t n) {
    if (!arr || n <= 0) return 0;
    int32_t s = 0;
    for (int32_t i = 0; i < n; i++) s += arr[i];
    return s;
}
