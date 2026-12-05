import { nativeHandle as native, version, engineVersion, abi, symbols } from './native.js';
import { build, main } from './build.js';
import { Value, valueFromJS, Context, Runtime, Jit, exportNames, exportSignature,
         detectModule, bitsToNumber, numberToBits, handleStats } from './deep.js';
import * as multiFromDll from 'mochimulti';

export { build, main };
export { nativeHandle, version, engineVersion, abi, symbols } from './native.js';
export { Value, valueFromJS, Context, Runtime, Jit, exportNames, exportSignature,
         detectModule, bitsToNumber, numberToBits, handleStats } from './deep.js';

/* One steering door, one governor state.
 * When mochijsnative's DLL is the MERGED build it already carries the whole
 * governor surface, so use it as the single source (one DLL, no separate
 * mochimulti load); otherwise fall back to the standalone mochimulti module.
 * `version` is NOT part of the raw surface below — the wrapper's own version
 * (mochijsnative's) stays, and the governor's is `multi.version`. */
const governor = (native && typeof native.poolNew === 'function') ? native : multiFromDll;
export const {
    cores, hostInfo, errorCodes,
    poolNew, poolPost, broadcast, poll, poolTerminate, poolSize,
    workerKill, workers, reply,
    ioMode, ioSetMode, ioRead, ioWrite, ioAwait, ioCancel, ioStat,
    globalSet, globalGet, globalVersion, globalDelete, globalKeys, globalSnapshot,
    contexts, contextRevoke,
    mutexNew, mutexDelete, mutexAcquire, mutexRelease, mutexes,
    limits, setLimits, inventory, stats, watchdog, reset
} = governor;
/* friendly object-style helpers stay flat too */
export const multiworkers = multiFromDll.multiworkers;
export const multiio = multiFromDll.multiio;
export const globalContext = multiFromDll.globalContext;
export const control = multiFromDll.control;
/* the governor namespace: friendly helpers overlaid with the one-DLL raw
 * functions, so multi.poolNew === poolNew (merged) while multiworkers() stays. */
const GOV_NAMES = ['cores','hostInfo','errorCodes','poolNew','poolPost','broadcast','poll',
  'poolTerminate','poolSize','workerKill','workers','reply','ioMode','ioSetMode','ioRead',
  'ioWrite','ioAwait','ioCancel','ioStat','globalSet','globalGet','globalVersion',
  'globalDelete','globalKeys','globalSnapshot','contexts','contextRevoke','mutexNew',
  'mutexDelete','mutexAcquire','mutexRelease','mutexes','limits','setLimits','inventory',
  'stats','watchdog','reset'];
const multi = Object.assign({}, multiFromDll);
for (const k of GOV_NAMES) {
    if (governor[k] !== undefined) multi[k] = governor[k];
}
export { multi, multi as governor };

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
    /* governor surface: flat raw names + friendly helpers + the namespace */
    multiworkers,
    multiio,
    globalContext,
    control,
    multi,
    governor: multi
};
