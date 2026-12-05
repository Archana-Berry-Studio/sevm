# mochimulti

OS-controller-grade resource governor for the MochiBerry (SEVM) engine:
multicore worker threads, blocking + non-blocking IO, a process-global key
registry, and a native mutex arbiter — all behind fail-closed limits.

Source: `native/mochimulti.c`. Binary: `mochi_modules/mochimulti/lib/`.
Loaded through `mochinode`'s `loadNative('mochimulti')` (same layout as
`mochifs`). App-level wrapper: `node_modules/mochimulti/index.js`.

## Design rules (these are the contract, not nice-to-haves)

- **One `MBJSRuntime` per OS thread. A `MBJSValue` never crosses a thread.**
  The worker owns its runtime and its teardown; the parent never frees it.
  Handles, ids, and JSON strings cross, never live JS values.
- **Every limit fails closed.** No limit violation ever retries or silently
  succeeds. All of them are coded errors:

  | code | meaning |
  |---|---|
  | `MM_WLE` | Worker Limit Exceeded |
  | `MM_TLE` | Thread Limit Exceeded |
  | `MM_CLE` | Context Limit Exceeded |
  | `MM_MxLE` | Mutex Limit Exceeded / time limit / wrong owner |
  | `MM_MLE` | Message Limit Exceeded |
  | `MM_IOLE` | IO Job Limit Exceeded (also: unknown/finished job) |
  | `MM_WKE` | Worker killed (timeout, budget, revoke, terminate) |
  | `MM_REV` | access revoked |
  | `MM_ARGS` | argument error |
  | `MM_TIMEOUT` | `ioAwait` / worker-online timed out |

- **Dead workers are reaped, not left as zombies.** A watchdog kill is only a
  mark; the slot and the thread/worker/context counters are released by the
  reaper, which runs on the parent from `watchdog()`, `inventory()`, `poll()`
  and `poolTerminate()`. 30 create/use/kill rounds leave `workers:0 threads:0
  contexts:0` behind (see `selftest/mm-t6-stress.js`).
- **A cooperative stop can be escaped in JS.** A worker busy in one long
  callback never reaches the dispatch loop, so after `kill_grace_ms` the
  parent escalates to a hard kill — but only after proving with
  `TryEnterCriticalSection` that the worker does not hold `g_lock`, because
  `TerminateThread()` on a lock holder would deadlock the whole governor.
  A still-locking worker is retried on the next watchdog call. Hard kills are
  counted as `hardKills` in `inventory()` / `stats()`; a hard-killed worker's
  runtime is deliberately abandoned rather than freed from a foreign thread.
- **Owned resources are freed by their thread.** `w->ctx` / `w->rt` are freed
  by the worker itself before it sets `dead`; only then does the parent drop
  the handle.

## Measured (not claimed)

- `selftest/mochi-multi.js` → **32 passed, 0 failed**, 3/3 runs.
- `selftest/mm-t6-stress.js` → churn, watchdog kill + reap, revoke, 3/3 runs.
- `selftest/mm-t7-parallel.js` → 4 workers × 600 ms of spinning finish in
  **627 ms** wall (serial would be >=2400 ms); `usage` shows `threads:4
  workers:4 contexts:4` while they run. Real multicore, not promises.
- `selftest/mm-t8-esm-import.js` → a plain `import * as mm from 'mochimulti'`
  (no `loadNative`, no wrapper) exposes **44** exports and drives a worker to
  a real answer (`fact(5) = 120`).

The engine resolves the specifier to the JS package rather than the DLL, so
`index.js` re-exports the whole native surface. Both styles work:

```js
import * as mm from 'mochimulti';          // mm.cores(), mm.poolNew(...)
import { multiworkers, control } from 'mochimulti';   // object-style API
```

## API (JS side)

```js
import { multiworkers, multiio, globalContext, control } from 'mochimulti';

const pool = await multiworkers(4, { entry: 'worker.js' });
pool.broadcast({ cmd: 'fact', n: 10 });          // reaches every worker
const replies = await pool.poll(2000);           // [{ from, data }]

const io = multiio();
io.setMode('nonblocking');
const h = io.readHandle('file.txt');             // handle, returns at once
const r = await io.await(h, 5000);               // resolves with bytes

const g = globalContext();
g.set('plan', { step: 1 });
g.get('plan');                                   // zero native calls if the
                                                 // key's version is unchanged

const ctl = control();
ctl.setWorkerTimeout(500);
ctl.kill(1, 'TERM', true);                       // force kill one worker
ctl.watchdog();                                  // sweep + reap now
ctl.inventory();                                 // limits, usage, workers, mutexes
```

Worker scripts `import * as mm from 'mochimulti'`, set
`globalThis.onmessage` and answer with `postMessage(obj)`. Control frames
(`{"__mm_event":"online"|"load-error"}`) travel in the same inbox as data;
filter them out before counting answers.

## Host API gotchas (learned the hard way — keep these in sync)

- `mbjs_init_module_std/os` take **`(ctx, name)`**, not `(rt)`.
- `mbjs_std_add_helpers` is **`(ctx, argc, char **argv)`**, not `(ctx, int)`.
- `mbjs_std_await` returns **`MBJSValue`**; `mbjs_std_dump_error` returns void.
- Module eval must follow `mbjs-cli.c:eval_buf()` exactly:
  `MBJS_EVAL_FLAG_COMPILE_ONLY` → `mbjs_module_set_import_meta` →
  `MBJS_EvalFunction` → `mbjs_std_await`. `MBJS_EvalFunction` **consumes** the
  compiled module, so freeing it again double-frees (asserts at
  `MBJS_REF_COUNT(p) > 0`, mbjs.c:7706, and `abort()`s the process).
- `MBJSValue` is a **struct**, so `MBJS_VALUE_GET_FLOAT64` only decodes the
  FLOAT64 tag; read int32 by tag or every integer becomes `0`.
- `MBJS_NewInt32/NewBool/NewFloat64` are `static inline` in `mbjs.h` — call
  directly, never resolve them from the host image.

## Build

```sh
cd /e/sevm/native && gcc -O2 -shared -static \
  -DMBJS_NG_MODULE_BUILD -I E:/bcf/mochiberry -I . \
  -o E:/sevm/mochi_modules/mochimulti/lib/mochimulti_x86_64.dll mochimulti.c
```

`-static` matters: a non-statically linked DLL depends on libgcc/mcfgthread
and fails to load (Windows error 126). `-DMM_TRACE` builds a debug DLL that
traces the worker path on stderr; production builds must not set it.

## Run

```sh
cd /e/sevm
E:/bcf/mochiberry/build_manual/mbjs.exe selftest/mochi-multi.js
E:/bcf/mochiberry/build_manual/mbjs.exe selftest/mm-t6-stress.js
E:/bcf/mochiberry/build_manual/mbjs.exe selftest/mm-t7-parallel.js
```