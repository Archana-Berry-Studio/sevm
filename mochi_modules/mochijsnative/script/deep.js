import { nativeHandle as host } from './native.js';

function id(value) {
    return Number(value);
}

/* Every method that consumes a Value must reject anything else loudly.
   Forwarding a plain object used to send `undefined` as the slot, and the C
   side then silently operated on handle 0 -- a mystery bug, not an error. */
function slotOf(value, where) {
    if (!(value instanceof Value)) {
        throw new TypeError('mochijsnative: ' + where + ' expects a Value, got ' +
            (value === null ? 'null' : typeof value));
    }
    if (value.released) throw new Error('mochijsnative: ' + where + ' got a freed Value');
    if (value.context && value.context.closed) {
        throw new Error('mochijsnative: ' + where + ' got a Value from a closed Context');
    }
    return value.slot;
}

export function bitsToNumber(bits) {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt(bits), true);
    return view.getFloat64(0, true);
}

export function numberToBits(value) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, Number(value), true);
    return view.getBigUint64(0, true);
}

export class Value {
    constructor(context, slot) {
        this.context = context;
        this.slot = id(slot);
        this.released = false;
    }

    get live() {
        return !this.released && !(this.context && this.context.closed);
    }

    /* Values die with their context; using one afterwards is a use-after-free
       in the engine, so refuse loudly instead of corrupting the heap. */
    assertLive() {
        if (this.released) throw new Error('mochijsnative: Value was already freed');
        if (this.context && this.context.closed) {
            throw new Error('mochijsnative: Value belongs to a closed Context');
        }
        return this;
    }

    get type() {
        this.assertLive();
        return host.valueType(this.slot);
    }

    isException() {
        return Number(host.valueIsException(this.assertLive().slot)) !== 0;
    }

    toNumber() {
        return bitsToNumber(host.valueToNumber(this.assertLive().slot));
    }

    toInt(wide = false) {
        return Number(host.valueToInt(this.assertLive().slot, wide ? 1 : 0));
    }

    toStringValue() {
        return host.valueToString(this.assertLive().slot);
    }

    json() {
        return host.valueJson(this.assertLive().slot);
    }

    check() {
        if (!this.isException()) return this;
        const message = this.toStringValue();
        this.free();
        throw new Error('mochijsnative: ' + message);
    }

    free() {
        if (this.released) return;
        host.valueFree(this.slot);
        this.released = true;
    }

    /* v0.4: engine-control value ops */
    dup() {
        return new Value(this.context, host.valueDup(this.assertLive().slot));
    }

    toBool() {
        return Number(host.valueToBool(this.assertLive().slot)) !== 0;
    }

    eq(other) {
        return Number(host.valueEq(this.assertLive().slot, slotOf(other, 'Value.eq'))) !== 0;
    }

    isError() {
        return Number(host.valueIsError(this.assertLive().slot)) !== 0;
    }

    isFunction() {
        return Number(host.valueIsFunction(this.assertLive().slot)) !== 0;
    }
}

export function valueFromJS(context, value) {
    if (value === null) return new Value(context, host.valueNew(context.id, 'null'));
    if (value === undefined) return new Value(context, host.valueNew(context.id, 'undefined'));
    if (typeof value === 'boolean') return new Value(context, host.valueNew(context.id, 'bool', value ? 1 : 0));
    if (typeof value === 'number') return new Value(context, host.valueNew(context.id, 'float', numberToBits(value)));
    if (typeof value === 'bigint') return new Value(context, host.bigintNew(context.id, 0, BigInt.asUintN(64, value)));
    if (typeof value === 'string') return new Value(context, host.valueNew(context.id, 'string', value));
    if (value instanceof Value) return value;
    if (value && typeof value.json === 'function')
        return context.jsonParse(value.json());
    throw new TypeError('mochijsnative: unsupported value ' + typeof value);
}

export class Context {
    constructor(runtime, withStd = true) {
        this.runtime = runtime;
        this.id = id(host.contextNew(runtime.id, withStd ? 1 : 0));
        this.closed = false;
        if (this.id < 0) throw new Error(host.lastError());
        if (runtime && Array.isArray(runtime._contexts)) runtime._contexts.push(this);
    }

    value(kind, ...args) {
        return new Value(this, host.valueNew(this.id, kind, ...args));
    }

    number(value) {
        return valueFromJS(this, value);
    }

    evalRaw(source, filename = '<eval>', flags = 0) {
        return new Value(this, host.eval(this.id, String(source), String(filename), flags));
    }

    eval(source, filename = '<eval>', flags = 0) {
        return this.evalRaw(source, filename, flags).check();
    }

    evalModuleRaw(source, filename) {
        return new Value(this, host.evalModule(this.id, String(source), String(filename)));
    }

    evalModule(source, filename) {
        return this.evalModuleRaw(source, filename).check();
    }

    jsonParse(text) {
        return new Value(this, host.jsonParse(this.id, String(text))).check();
    }

    get global() {
        return new Value(this, host.getGlobal(this.id));
    }

    get(name) {
        const globalObject = this.global;
        try {
            return new Value(this, host.getProp(this.id, globalObject.slot, String(name)));
        } finally {
            globalObject.free();
        }
    }

    set(name, value) {
        const globalObject = this.global;
        const owned = !(value instanceof Value);
        const stored = valueFromJS(this, value);
        try {
            return Number(host.setProp(this.id, globalObject.slot, String(name), stored.slot));
        } finally {
            globalObject.free();
            if (owned) stored.free();
        }
    }

    call(name, ...args) {
        const fn = this.get(name);
        const values = args.map((arg) => valueFromJS(this, arg));
        try {
            return new Value(this, host.callValue(this.id, fn.slot, 0, ...values.map((v) => v.slot))).check();
        } finally {
            fn.free();
            values.forEach((v) => v.free());
        }
    }

    invoke(value, thisValue, ...args) {
        const fn = value instanceof Value ? value : valueFromJS(this, value);
        const self = thisValue === undefined || thisValue === null ? null : valueFromJS(this, thisValue);
        const values = args.map((arg) => valueFromJS(this, arg));
        try {
            return new Value(this, host.callValue(this.id, fn.slot, self ? self.slot : 0,
                ...values.map((v) => v.slot))).check();
        } finally {
            if (!(value instanceof Value)) fn.free();
            if (self) self.free();
            values.forEach((v) => v.free());
        }
    }

    await(value) {
        const stored = value instanceof Value ? value : valueFromJS(this, value);
        try {
            const slot = host.await(this.id, stored.slot);
            stored.released = true;
            return new Value(this, slot).check();
        } finally {
            if (!(value instanceof Value)) stored.free();
        }
    }

    exception() {
        return new Value(this, host.getException(this.id));
    }

    dumpError() {
        host.dumpError(this.id);
    }

    loop(once = false) {
        return Number(host.loop(this.id, once ? 1 : 0));
    }

    /* prepare standard globals on a context that was created without std. */
    std() {
        const r = Number(host.contextStd(this.id));
        if (r !== 0) throw new Error('mochijsnative: contextStd failed');
        return this;
    }

    close() {
        if (this.closed) return;
        host.contextFree(this.id);
        this.closed = true;
        if (this.runtime && Array.isArray(this.runtime._contexts)) {
            const i = this.runtime._contexts.indexOf(this);
            if (i >= 0) this.runtime._contexts.splice(i, 1);
        }
    }

    /* ---- v0.4: object / property / prototype / error / introspection ---- */

    newObject() { return new Value(this, host.newObject(this.id)); }

    newArray() { return new Value(this, host.newArray(this.id)); }

    propDefine(obj, name, value, flags = 7 /* C_W_E */) {
        const target = slotOf(obj, 'propDefine');
        const stored = valueFromJS(this, value);
        try {
            return Number(host.propDefine(target, String(name), stored.slot, flags));
        } finally {
            stored.free();
        }
    }

    propHas(obj, name) { return Number(host.propHas(slotOf(obj, 'propHas'), String(name))) !== 0; }

    propDelete(obj, name) { return Number(host.propDelete(slotOf(obj, 'propDelete'), String(name))); }

    propKeys(obj) { return JSON.parse(host.propKeys(slotOf(obj, 'propKeys'))); }

    protoGet(obj) { return new Value(this, host.protoGet(slotOf(obj, 'protoGet'))); }

    protoSet(obj, proto) {
        return Number(host.protoSet(slotOf(obj, 'protoSet'), slotOf(proto, 'protoSet(proto)')));
    }

    throwError(kind = 'type', message = 'error') {
        host.throwError(this.id, String(kind), String(message));
    }

    hasException() { return Number(host.exceptionHas(this.id)) !== 0; }

    stringify(value, indent = 0) {
        const stored = value instanceof Value ? value : valueFromJS(this, value);
        try {
            return host.stringify(this.id, stored.slot, indent);
        } finally {
            if (!(value instanceof Value)) stored.free();
        }
    }

    bigint(bits) {
        return new Value(this, host.bigintNew(this.id, 0, BigInt.asUintN(64, BigInt(bits))));
    }

    promise() {
        const p = JSON.parse(host.promiseNew(this.id));
        return {
            promise: new Value(this, p.promise),
            resolve: new Value(this, p.resolve),
            reject: new Value(this, p.reject)
        };
    }

    memoryUsage() { return JSON.parse(host.memoryUsage(this.runtime.id)); }
}

export class Runtime {
    constructor() {
        this.id = id(host.runtimeNew());
        this._contexts = [];
        this.closed = false;
        if (this.id < 0) throw new Error(host.lastError());
    }

    limits(stackBytes = 0, memoryBytes = 0) {
        host.runtimeLimits(this.id, stackBytes, memoryBytes);
        return this;
    }

    context(withStd = true) {
        return new Context(this, withStd);
    }

    memoryUsage() {
        return JSON.parse(host.memoryUsage(this.id));
    }

    close() {
        if (this.closed) return;
        /* the runtime owns the memory of every context it handed out */
        for (const ctx of this._contexts.slice()) ctx.close();
        host.runtimeFree(this.id);
        this.closed = true;
    }

    /* alias -- dispose() is what most people reach for first */
    dispose() {
        this.close();
    }
}

export class Jit {
    constructor(options = {}) {
        const opts = options || {};
        this.id = id(host.jitNew(
            opts.backend === undefined ? 0 : opts.backend,
            opts.cc || '',
            opts.ccFlags || '',
            opts.incDir || 'E:/bcf/mochiberry',
            opts.libDir || 'E:/bcf/mochiberry/build_manual',
            opts.hotThreshold || 0,
            opts.tmpDir || '',
            opts.cacheDir || ''
        ));
        if (this.id < 0) throw new Error(host.lastError());
    }

    get backend() {
        return host.jitInfo(this.id, 0);
    }

    get lastError() {
        return host.jitInfo(this.id, 1);
    }

    get stats() {
        return JSON.parse(host.jitStats(this.id));
    }

    compile(context, source, name = '<jit>') {
        const slot = host.jitCompile(this.id, context.id, String(source), String(name));
        if (id(slot) < 0) throw new Error(this.lastError || host.lastError());
        return { id: id(slot), context };
    }

    invoke(compiled, thisValue, ...args) {
        const values = args.map((arg) => valueFromJS(compiled.context, arg));
        const self = thisValue === undefined || thisValue === null ? null : valueFromJS(compiled.context, thisValue);
        try {
            const slot = host.jitInvoke(compiled.id, self ? self.slot : 0, ...values.map((v) => v.slot));
            return new Value(compiled.context, slot).check();
        } finally {
            if (self) self.free();
            values.forEach((v) => v.free());
        }
    }

    call(context, source, name, thisValue, ...args) {
        const values = args.map((arg) => valueFromJS(context, arg));
        const self = thisValue === undefined || thisValue === null ? null : valueFromJS(context, thisValue);
        try {
            const slot = host.jitCall(this.id, context.id, String(source), String(name),
                self ? self.slot : 0, ...values.map((v) => v.slot));
            return new Value(context, slot).check();
        } finally {
            if (self) self.free();
            values.forEach((v) => v.free());
        }
    }

    cleanup(context) {
        host.jitCleanup(this.id, context.id);
    }

    close() {
        host.jitFree(this.id);
    }
}

/* meta-programming: detect whether a source string is an ES module. */
export function detectModule(source) {
    return Number(host.detectModule(String(source))) !== 0;
}

export function hostBase() {
    return Number(host.hostBase());
}

export function hostExport(name) {
    return host.hostExport(String(name));
}

export function lastError() {
    return host.lastError();
}

export function exportNames() {
    return JSON.parse(host.exportNames());
}

export function exportSignature(name) {
    return host.exportSignature(String(name));
}

export function handleStats() {
    return JSON.parse(host.handleStats());
}

export default {
    Value,
    valueFromJS,
    Context,
    Runtime,
    Jit,
    exportNames,
    exportSignature,
    detectModule,
    hostBase,
    hostExport,
    lastError,
    handleStats,
    bitsToNumber,
    numberToBits
};
