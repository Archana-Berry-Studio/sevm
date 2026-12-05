import { nativeHandle as native, version, engineVersion, abi, symbols } from './native.js';
import { build, main } from './build.js';
import { Value, valueFromJS, Context, Runtime, Jit, exportNames, exportSignature,
         detectModule, bitsToNumber, numberToBits, handleStats } from './deep.js';
import { loadNative } from '../mochinode/index.js';

export { build, main };
export { nativeHandle, version, engineVersion, abi, symbols } from './native.js';
export { Value, valueFromJS, Context, Runtime, Jit, exportNames, exportSignature,
         detectModule, bitsToNumber, numberToBits, handleStats } from './deep.js';

/* ------------------------------------------------------------------ */
/* One steering door, ONE governor state                                */
/* ------------------------------------------------------------------
 * When mochijsnative's DLL is the MERGED build (MM_MERGE_MOCHIMULTI) the
 * whole governor surface lives in THIS DLL, so `native` IS the governor.
 * Only when it is not do we reach for the standalone mochimulti DLL, and
 * even then lazily: mochijsnative must never need mochimulti just to load.
 *
 * Everything below (flat names, friendly helpers, the namespace) is built
 * on top of that single handle, so there is exactly ONE worker table, one
 * mutex arbiter, one global context and one limit set -- never two. The
 * previous version imported the mochimulti JS package directly, which made
 * control()/multiworkers()/globalContext() operate on a SECOND governor
 * with its own state (a pool created through poolNew was invisible to
 * control().workers()); the helpers are owned here now to fix that.
 * ------------------------------------------------------------------ */
let governorNative = (native && typeof native.poolNew === 'function') ? native : null;
let governorFallbackError = null;
if (!governorNative) {
    try {
        governorNative = await loadNative('mochimulti');
    } catch (error) {
        governorFallbackError = error;
    }
}

export const {
    cores, hostInfo, errorCodes, governorVersion,
    poolNew, poolPost, broadcast, poll, poolTerminate, poolSize,
    workerKill, workers, reply,
    ioMode, ioSetMode, ioRead, ioWrite, ioAwait, ioCancel, ioStat,
    globalSet, globalGet, globalVersion, globalDelete, globalKeys, globalSnapshot,
    contexts, contextRevoke,
    mutexNew, mutexDelete, mutexAcquire, mutexRelease, mutexes,
    limits, setLimits, inventory, stats, watchdog, reset
} = governorNative || {};

function gov() {
    if (governorNative) return governorNative;
    throw new Error('mochijsnative: governor unavailable (not a merged build and no mochimulti module): '
        + (governorFallbackError ? governorFallbackError.message : 'not loaded'));
}

/* the governor namespace: friendly helpers overlaid with the raw surface of
 * the SAME handle, so multi.poolNew === poolNew (never a second module). */
const GOV_NAMES = ['cores','hostInfo','errorCodes','governorVersion','poolNew','poolPost','broadcast','poll',
  'poolTerminate','poolSize','workerKill','workers','reply','ioMode','ioSetMode','ioRead',
  'ioWrite','ioAwait','ioCancel','ioStat','globalSet','globalGet','globalVersion',
  'globalDelete','globalKeys','globalSnapshot','contexts','contextRevoke','mutexNew',
  'mutexDelete','mutexAcquire','mutexRelease','mutexes','limits','setLimits','inventory',
  'stats','watchdog','reset'];
const multi = {
    version: null,
    multiworkers,
    multiio,
    globalContext,
    control
};
if (governorNative) {
    for (const k of GOV_NAMES) {
        if (governorNative[k] !== undefined) multi[k] = governorNative[k];
    }
    const gv = (typeof governorNative.governorVersion === 'function')
        ? governorNative.governorVersion()
        : (typeof governorNative.version === 'function' ? governorNative.version() : null);
    if (gv !== undefined) multi.version = gv;
}
export { multi, multi as governor };

/* ------------------------------------------------------------------ */
/* D. the governor: limits, kill / revoke, live inventory               */
/* ------------------------------------------------------------------ */
export function control() {
    const n = gov();
    return {
        errorCodes: () => n.errorCodes(),
        limits: () => n.limits(),
        setLimits(o) {
            /* STRICT: a governor limit is a safety valve, so a typo must never
             * be swallowed. Unknown keys, non-finite values, and negative
             * numbers are rejected out loud -- before the native side sees
             * them. `enabled` is read-only: the governor cannot be switched
             * off at runtime. */
            if (o === null || typeof o !== 'object' || Array.isArray(o))
                throw new Error('mochijsnative: setLimits expects a plain object of governor limits');
            const KNOWN = ['maxThreads', 'maxWorkers', 'maxContexts', 'maxMutexes',
                'maxMessages', 'maxIoJobs', 'workerMemBytes', 'workerStackBytes',
                'workerTimeoutMs', 'workerBudgetBytes', 'lockTimeLimitUs', 'killGraceMs'];
            for (const k of Object.keys(o)) {
                if (k === 'enabled') {
                    if (o[k] === true) continue; /* idempotent confirmation */
                    throw new Error('mochijsnative: the governor cannot be disabled at runtime (enabled is read-only)');
                }
                if (KNOWN.indexOf(k) < 0)
                    throw new Error('mochijsnative: unknown limit "' + k + '" (known: ' + KNOWN.join(', ') + ')');
                const v = o[k];
                if (typeof v !== 'number' || !Number.isFinite(v) || v < 0)
                    throw new Error('mochijsnative: limit "' + k + '" must be a finite number >= 0');
            }
            return n.setLimits(o);
        },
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
        ioStat: (p) => { if (p === undefined || p === null) throw new Error('control.ioStat(path) needs a path'); return n.ioStat(p); },
        version: () => (typeof n.governorVersion === 'function') ? n.governorVersion() : n.version(),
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
/* C. process-global context (zero-latency read via a version memo)     */
/* ------------------------------------------------------------------ */
export function globalContext() {
    const n = gov();
    const memo = new Map();     /* key -> { version, value } */
    return {
        set(k, v, ttlMs) { const out = n.globalSet(k, v, ttlMs || 0); memo.delete(k); return out; },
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
/* B. blocking / non-blocking IO                                        */
/* ------------------------------------------------------------------ */
export function multiio() {
    const n = gov();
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
                const r = await n.ioAwait(h, 30000);
                return r;
            } catch (e) {
                if (typeof e === 'number') return { ok: false, error: String(e) };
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
            const payload = typeof data === 'string' ? data : String(data);
            if (n.ioMode() === 0) return await n.ioWrite(path, payload);
            const h = n.ioWrite(path, payload);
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
                throw new Error('multiio.readHandle() needs nonblocking mode');
            return n.ioRead(path);
        },
        writeHandle(path, data) {
            if (n.ioMode() === 0)
                throw new Error('multiio.writeHandle() needs nonblocking mode');
            return n.ioWrite(path, typeof data === 'string' ? data : String(data));
        }
    };
}

/* base64 -> UTF-8 text, pure JS (the engine has no atob here) */
function fromBase64(s) {
    if (!s) return '';
    /* the digit range is built from char codes, not literals */
    let digits = '';
    for (let d = 0; d < 10; d++) digits += String.fromCharCode(48 + d);
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz' + digits + '+/';
    let bits = 0, value = 0;
    const chars = [];
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '=' || c === '\n' || c === '\r' || c === ' ') break;
        const idx = A.indexOf(c);
        if (idx < 0) continue;
        value = (value << 6) | idx;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            chars.push((value >> bits) & 0xff);
        }
    }
    /* decode the byte sequence as UTF-8 */
    let out = '';
    let i = 0;
    while (i < chars.length) {
        const c = chars[i];
        if (c < 0x80) { out += String.fromCharCode(c); i += 1; }
        else if (c < 0xe0) { out += String.fromCharCode(((c & 0x1f) << 6) | (chars[i + 1] & 0x3f)); i += 2; }
        else if (c < 0xf0) {
            out += String.fromCharCode(((c & 0x0f) << 12) | ((chars[i + 1] & 0x3f) << 6) | (chars[i + 2] & 0x3f));
            i += 3;
        } else {
            const cp = (((c & 0x07) << 18) | ((chars[i + 1] & 0x3f) << 12) |
                ((chars[i + 2] & 0x3f) << 6) | (chars[i + 3] & 0x3f)) - 0x10000;
            out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
            i += 4;
        }
    }
    return out;
}

/* ------------------------------------------------------------------ */
/* A. multicore worker pool                                             */
/* ------------------------------------------------------------------ */
export async function multiworkers(count, opts) {
    const n = gov();
    const o = opts || {};
    const want = count > 0 ? count : n.cores();
    const entry = o.entry || o.module || o.path || o.scriptPath;
    if (!entry) throw new Error('mochijsnative: multiworkers needs { entry: <worker script path> }');

    let base;
    try {
        base = n.poolNew(want, entry, o.workerData === undefined ? null : JSON.stringify(o.workerData));
    } catch (e) {
        const code = e && e.code ? e.code : 'MM_WLE';
        throw new Error(`mochijsnative: could not start ${want} workers (${code}: ${e && e.message})`);
    }

    const pool = {
        id: base,
        size: () => n.poolSize(base),
        post: (data, index) => n.poolPost(base, index || 0,
            typeof data === 'string' ? data : JSON.stringify(data)),
        broadcast: (data) => n.broadcast(base,
            typeof data === 'string' ? data : JSON.stringify(data)),
        /* the raw reply array; each item is { from, data } */
        poll: async (timeout) => n.poll(timeout === undefined ? 0 : timeout),
        /* map(items) -> array of results */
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

/* ------------------------------------------------------------------ */
/* One door for BOTH counters: the engine handle stats AND the governor  */
/* usage/limits, so observability can never disagree across doors.       */
/* ------------------------------------------------------------------ */
export function fullStats() {
    const engine = handleStats();
    if (!governorNative || typeof governorNative.inventory !== 'function')
        return { engine, governor: null };
    const inv = governorNative.inventory();
    return {
        engine,
        governor: {
            usage: inv.usage,
            limits: inv.limits,
            violations: inv.violations,
            ops: inv.ops,
            hardKills: inv.hardKills,
            ioMode: inv.ioMode
        }
    };
}

export function hostBase() {
    return native.hostBase();
}

export function hostExport(name) {
    return native.hostExport(String(name));
}

export function bind(name, signature = 'ptr()') {
    return Number(native.bind(String(name), String(signature)));
}

export function call(id, ...args) {
    return native.call(Number(id), ...args);
}

export function unbind(id) {
    return native.unbind(Number(id));
}

export function ffi(name, signature = 'ptr()') {
    const slot = bind(name, signature);
    if (slot < 0) throw new Error('mochijsnative: cannot bind ' + name + ': ' + native.lastError());
    const fn = (...args) => call(slot, ...args);
    fn.id = slot;
    fn.symbol = String(name);
    fn.signature = String(signature);
    fn.close = () => unbind(slot);
    return fn;
}

export function callOnce(name, signature = 'ptr()', ...args) {
    const fn = ffi(name, signature);
    try {
        return fn(...args);
    } finally {
        fn.close();
    }
}

export function decodeF64Bits(bits) {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt(bits), true);
    return view.getFloat64(0, true);
}

export function lastError() {
    return native.lastError();
}

export const mochiberry = {
    version: () => engineVersion,
    abi,
    symbols,
    host: (name, signature) => ffi(name, signature),
    call: (name, signature, ...args) => callOnce(name, signature, ...args),
    getVersion: () => {
        const bits = callOnce('MBJS_GetVersion', 'ptr()');
        return nativeResultString(bits);
    }
};

function nativeResultString(bits) {
    const p = BigInt(bits);
    return p === 0n ? '' : '0x' + p.toString(16);
}

export default {
    version,
    engineVersion,
    abi,
    symbols,
    hostBase,
    hostExport,
    bind,
    call,
    unbind,
    ffi,
    callOnce,
    decodeF64Bits,
    lastError,
    nativeHandle: native,
    mochiberry,
    build,
    main,
    Value,
    valueFromJS,
    Context,
    Runtime,
    Jit,
    exportNames,
    exportSignature,
    bitsToNumber,
    numberToBits,
    handleStats,
    fullStats,
    /* governor surface: flat raw names + friendly helpers + the namespace */
    multiworkers,
    multiio,
    globalContext,
    control,
    multi,
    governor: multi
};
