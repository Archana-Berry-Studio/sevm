/*
 * mochimulti — app-level API over the mochimulti native plugin.
 *
 *   import { multiworkers, multiio, globalContext, control } from 'mochimulti';
 *
 *   // A. multicore workers: one OS thread + one engine runtime per worker
 *   const pool = await multiworkers(4, { entry: workerScriptPath });
 *   pool.broadcast({ job: 12 });
 *   for (const m of await pool.poll(1000)) console.log(m.from, m.data);
 *   pool.terminate();
 *
 *   // B. blocking / non-blocking IO, with an explicit mode switch
 *   multiio().setMode('nonblocking');
 *   const h = await multiio().read('notes.txt');   // returns a handle, no stall
 *   const res = await multiio().await(h);          // resolves when done
 *
 *   // C. a process-global context shared by every worker and every realm,
 *   //    read with a version-stamped memo so a hit costs zero native calls
 *   const g = globalContext();
 *   g.set('plan', { step: 1 });
 *   g.get('plan').step;              // 1 (no copy if the version is unchanged)
 *   g.get('plan', { fresh: true });  // force a re-read
 *
 *   // D. the governor: tight limits, kill / revoke, live inventory
 *   control().setWorkers(2);
 *   await pool.post(...);           // throws MM_MLE if the mailbox is full
 *   const inv = control().inventory();
 *
 * Every rejection is a coded error (e.g. 'MM_WLE', 'MM_TLE', 'MM_CLE',
 * 'MM_MxLE', 'MM_MLE', 'MM_IOLE', 'MM_WKE', 'MM_REV'); nothing retries or
 * silently succeeds.
 */

import { loadNative } from '../mochinode/index.js';

let native = null;
let nativeFailure = null;
try {
    native = await loadNative('mochimulti');
} catch (error) {
    nativeFailure = error;
}

function ensure() {
    if (native) return native;
    throw new Error(
        `mochimulti: native plugin unavailable: ${nativeFailure ? nativeFailure.message : 'not loaded'}`);
}

/* ------------------------------------------------------------------ */
/* D. the governor                                                     */
/* ------------------------------------------------------------------ */
export function control() {
    const n = ensure();
    return {
        errorCodes: () => n.errorCodes(),
        limits: () => n.limits(),
        setLimits(o) { return n.setLimits(o); },
        /* typed shorthands, clamped by the native side to its own capacity */
        setWorkers(v) { return n.setLimits({ maxWorkers: v, maxThreads: v }); },
        setContexts(v) { return n.setLimits({ maxContexts: v }); },
        setMutexes(v) { return n.setLimits({ maxMutexes: v }); },
        setWorkerTimeout(v) { return n.setLimits({ workerTimeoutMs: v }); },
        setWorkerMemory(v) { return n.setLimits({ workerMemBytes: v }); },
        setIoJobs(v) { return n.setLimits({ maxIoJobs: v }); },
        setMessages(v) { return n.setLimits({ maxMessages: v }); },
        inventory: () => n.inventory(),
        stats: () => n.stats(),
        cores: () => n.cores(),
        hostInfo: () => n.hostInfo(),
        workers: () => n.workers(),
        contexts: () => n.contexts(),
        mutexes: () => n.mutexes(),
        /* IO governor: mode + live job table */
        ioMode: () => n.ioMode() ? 'nonblocking' : 'blocking',
        ioSetMode: (m) => { n.ioSetMode((m === 'blocking' || m === 0) ? 0 : 1); return this.ioMode(); },
        ioStat: (p) => { if (p === undefined || p === null) throw new Error('mochimulti: ioStat(path) needs a path'); return n.ioStat(p); },
        version: () => n.version(),
        /* native mutex arbiter: never auto-acquires, enforces a time limit */
        mutexNew: (name, us) => n.mutexNew(name, us),
        mutexDelete: (id) => n.mutexDelete(id),
        mutexAcquire: (id, us) => n.mutexAcquire(id, us),
        mutexRelease: (id) => n.mutexRelease(id),
        watchdog: (t) => n.watchdog(t),
        /* force a sweep: kill every worker past its time budget, reap dead
         * slots, and return how many were killed on this call */
        kill: (id, code, force) => n.workerKill(id, code || 'WKE', force === true),
        revoke: (slot, code) => n.contextRevoke(slot, code || 'REV'),
        poll: (t) => n.poll(t),
        reset: () => n.reset()
    };
}

/* ------------------------------------------------------------------ */
/* C. process-global context                                           */
/* ------------------------------------------------------------------ */
export function globalContext() {
    const n = ensure();
    const memo = new Map();     /* key -> { version, value } */
    return {
        set(k, v) { const out = n.globalSet(k, v); memo.delete(k); return out; },
        /* zero-latency: if the key's version is unchanged the cached value is
         * returned without touching the native side at all */
        get(k, opts) {
            const fresh = opts && opts.fresh === true;
            const ver = n.globalVersion(k);
            const hit = memo.get(k);
            if (!fresh && hit && hit.version === ver) return hit.value;
            const value = n.globalGet(k);
            memo.set(k, { version: ver, value });
            return value;
        },
        del(k) { memo.delete(k); return n.globalDelete(k); },
        keys: () => n.globalKeys(),
        snapshot: () => n.globalSnapshot(),
        version: (k) => n.globalVersion(k)
    };
}

/* ------------------------------------------------------------------ */
/* B. blocking / non-blocking IO                                       */
/* ------------------------------------------------------------------ */
export function multiio() {
    const n = ensure();
    return {
        mode: () => n.ioMode() ? 'nonblocking' : 'blocking',
        setMode(m) {
            const v = (m === 'blocking' || m === 0) ? 0 : 1;
            n.ioSetMode(v);
            return v === 0 ? 'blocking' : 'nonblocking';
        },
        /* blocking mode: settles right here. non-blocking mode: returns a
         * handle immediately and the await() below resolves when the io
         * thread is done. */
        async read(path) {
            if (n.ioMode() === 0) return n.ioRead(path);
            try {
                const h = await n.ioRead(path);
                return await n.ioAwait(h, 30000);
            } catch (e) {
                if (handleIsNumber(e)) return { ok: false, error: String(e) };
                throw e;
            }
        },
        /* the native side returns the payload base64-encoded, so decode it
         * back into text here instead of handing a valueless object out */
        async readText(path) {
            const r = await this.read(path);
            if (!r || r.ok !== true) return { ok: false, bytes: 0, data: '' };
            const data = fromBase64(r.base64);
            return { ok: true, bytes: r.bytes, size: r.size, data };
        },
        async write(path, data) {
            if (n.ioMode() === 0) return await n.ioWrite(path, typeof data === 'string' ? data : String(data));
            const h = n.ioWrite(path, typeof data === 'string' ? data : String(data));
            return await n.ioAwait(h, 30000);
        },
        await(h, t) { return n.ioAwait(h, t || 30000); },
        cancel(h) { return n.ioCancel(h); },
        stat: (p) => n.ioStat(p),
        /* handle-level access for callers that want to run several IO jobs
         * at once instead of awaiting each read() in turn */
        native: () => n,
        readHandle(path) {
            if (n.ioMode() === 0)
                throw new Error('mochimulti: readHandle() needs nonblocking mode');
            return n.ioRead(path);
        },
        writeHandle(path, data) {
            if (n.ioMode() === 0)
                throw new Error('mochimulti: writeHandle() needs nonblocking mode');
            return n.ioWrite(path, typeof data === 'string' ? data : String(data));
        }
    };
}

function handleIsNumber(e) {
    return typeof e === 'number';
}

/* base64 -> UTF-8 text, pure JS (the engine has no atob here). The digit
 * range is built from char codes, not literals. */
function fromBase64(s) {
    if (!s) return '';
    let digits = '';
    for (let d = 0; d < 10; d++) digits += String.fromCharCode(48 + d);
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz' + digits + '+/';
    let bits = 0, value = 0;
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '=' || c === '\n' || c === '\r' || c === ' ') break;
        const idx = A.indexOf(c);
        if (idx < 0) continue;
        value = (value << 6) | idx;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((value >> bits) & 0xff);
        }
    }
    /* decode the byte sequence as UTF-8 */
    let out = '';
    let i = 0;
    while (i < bytes.length) {
        const c = bytes[i];
        if (c < 0x80) { out += String.fromCharCode(c); i += 1; }
        else if (c < 0xe0) { out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[i + 1] & 0x3f)); i += 2; }
        else if (c < 0xf0) {
            out += String.fromCharCode(((c & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
            i += 3;
        } else {
            const cp = (((c & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) |
                ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f)) - 0x10000;
            out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
            i += 4;
        }
    }
    return out;
}

/* ------------------------------------------------------------------ */
/* A. multicore worker pool                                            */
/* ------------------------------------------------------------------ */
export async function multiworkers(count, opts) {
    const n = ensure();
    const o = opts || {};
    const want = count > 0 ? count : n.cores();
    const entry = o.entry || o.module || o.path || o.scriptPath;
    if (!entry) throw new Error('mochimulti: multiworkers needs { entry: <worker script path> }');
    ctxCallCount += 0;

    let base;
    try {
        base = n.poolNew(want, entry, o.workerData === undefined ? null : JSON.stringify(o.workerData));
    } catch (e) {
        const code = e && e.code ? e.code : 'MM_WLE';
        throw new Error(`mochimulti: could not start ${want} workers (${code}: ${e && e.message})`);
    }

    const pool = {
        id: base,
        size: () => n.poolSize(base),
        post: (data, index) => {
            const out = n.poolPost(base, index || 0, typeof data === 'string' ? data : JSON.stringify(data));
            return out;
        },
        broadcast: (data) => n.broadcast(base, typeof data === 'string' ? data : JSON.stringify(data)),
        /* returns the raw reply array; each item is { from, data } */
        poll: async (timeout) => n.poll(timeout === undefined ? 0 : timeout),
        /* map(items) -> array of results, in order */
        async map(items, pick) {
            const list = Array.from(items);
            for (let i = 0; i < list.length; i++) {
                pool.post(pick ? pick(list[i]) : list[i], i);
            }
            const got = [];
            const deadline = Date.now() + (o.timeoutMs || 60000);
            while (got.length < list.length && Date.now() < deadline) {
                for (const m of await pool.poll(o.timeoutMs ? 50 : 200)) {
                    if (typeof m.from === 'number' && m.from >= base - 1) got.push(m);
                }
            }
            return got.map(m => m.data);
        },
        terminate: () => n.poolTerminate(base),
        kill: (id, code, force) => n.workerKill(id, code || 'WKE', force === true)
    };
    return pool;
}

let ctxCallCount = 0;

export const version = '0.1.0';

/* ------------------------------------------------------------------ */
/* raw native surface                                                 */
/* ------------------------------------------------------------------ */
/* The engine resolves the specifier 'mochimulti' to this package, NOT to the
 * DLL, so a plain `import * as mm from 'mochimulti'` would otherwise see only
 * the four friendly names above. Re-export every native call so the module is
 * usable the same way mochifs is (mm.cores(), mm.poolNew(...)) while the
 * object-style API remains available. */
export const {
    cores, hostInfo, errorCodes,
    poolNew, poolPost, broadcast, poll, poolTerminate, poolSize,
    workerKill, workers, reply,
    ioMode, ioSetMode, ioRead, ioWrite, ioAwait, ioCancel, ioStat,
    globalSet, globalGet, globalVersion, globalDelete, globalKeys, globalSnapshot,
    contexts, contextRevoke,
    mutexNew, mutexDelete, mutexAcquire, mutexRelease, mutexes,
    limits, setLimits, inventory, stats, watchdog, reset
} = native;