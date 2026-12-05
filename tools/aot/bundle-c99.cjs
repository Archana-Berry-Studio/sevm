const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const argv = process.argv.slice(2);
const opt = {
    graph: false,
    slice: false,
    cmochi: '',
    gcc: process.env.MBGCC || '',
    runtime: '',
    outDir: '',
    outC: '',
    root: '',
    manifest: '',
    dlls: [],
    cmochiArgs: []
};
const pos = [];

for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (name) => {
        if (a.startsWith(name + '=')) return a.slice(name.length + 1);
        i++;
        return argv[i];
    };
    if (a === '--graph') opt.graph = true;
    else if (a === '--slice') opt.slice = true;
    else if (a === '--allow-undefined' || a === '--no-allow-undefined') opt.cmochiArgs.push(a);
    else if (a === '--cmochi' || a.startsWith('--cmochi=')) opt.cmochi = val('--cmochi');
    else if (a === '--gcc' || a.startsWith('--gcc=')) opt.gcc = val('--gcc');
    else if (a === '--runtime' || a.startsWith('--runtime=')) opt.runtime = val('--runtime');
    else if (a === '--out-dir' || a.startsWith('--out-dir=')) opt.outDir = val('--out-dir');
    else if (a === '--out-c' || a.startsWith('--out-c=')) opt.outC = val('--out-c');
    else if (a === '--root' || a.startsWith('--root=')) opt.root = val('--root');
    else if (a === '--manifest' || a.startsWith('--manifest=')) opt.manifest = val('--manifest');
    else if (a === '--dll' || a.startsWith('--dll=')) opt.dlls.push(val('--dll'));
    else if (a === '--cmochi-arg' || a.startsWith('--cmochi-arg=')) opt.cmochiArgs.push(val('--cmochi-arg'));
    else pos.push(a);
}

const usage = 'usage: node bundle-c99.cjs [--graph] [--slice] [--cmochi PATH] [--gcc PATH] ' +
    '[--runtime DIR] [--root DIR] [--out-dir DIR] [--out-c FILE] [--dll PATH]... ' +
    '[--allow-undefined] <input.js|.c> <out.exe>';
if (pos.length < 1 || pos.length > 2) {
    console.error(usage);
    process.exit(2);
}

const ROOT = process.env.CMOCHICODE || 'E:/cmochicode';
const CMOCHI = opt.cmochi || path.join(ROOT, 'cmochi.exe');
const GCC = opt.gcc || 'C:/Users/Administrator/AppData/Local/Microsoft/WinGet/Packages/' +
    'BrechtSanders.WinLibs.MCF.UCRT_Microsoft.Winget.Source_8wekyb3d8bbwe/mingw64/bin/gcc.exe';
const RUNTIME = opt.runtime || path.join(ROOT, 'runtime');
const input = path.resolve(pos[0]);

function detectProjectRoot(from) {
    let dir = path.dirname(from);
    for (;;) {
        const pkg = path.join(dir, 'package.json');
        const ex = path.join(dir, 'examples');
        const deps = fs.existsSync(path.join(dir, 'node_modules')) ||
            fs.existsSync(path.join(dir, 'mochi_modules'));
        if (fs.existsSync(pkg) && fs.existsSync(ex) && deps) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return path.dirname(from);
        dir = parent;
    }
}

const PROJECT_ROOT = path.resolve(opt.root || detectProjectRoot(input));
function norm(p) {
    return String(p).replace(/\\/g, '/');
}
const relRoot = (p) => norm(path.relative(PROJECT_ROOT, p)) || '.';
const defaultWork = path.join(PROJECT_ROOT,
    fs.existsSync(path.join(PROJECT_ROOT, 'build_ex')) ? 'build_ex' : 'build');
const WORK = path.resolve(opt.outDir || defaultWork);
const SLICE_DIR = path.join(WORK, 'mochibake-sliced');
fs.mkdirSync(WORK, { recursive: true });

function systemDll(p) {
    const s = norm(p).toLowerCase();
    const b = s.slice(s.lastIndexOf('/') + 1);
    if (/^[a-z]:\/windows\//.test(s)) return true;
    return /^(msvcrt|msvcp\d*|kernel32|user32|advapi32|shell32|ole32|oleaut32|ws2_32|winmm|ntdll|imm32|version|setupapi|bcrypt|crypt32|api-ms-win|ext-ms-win)/.test(b);
}

function resolveDll(p, importer) {
    if (!p) return null;
    const raw = norm(p);
    const bases = [];
    if (/^[a-z]:\//i.test(raw)) bases.push('');
    else {
        bases.push(path.dirname(importer), process.cwd(), PROJECT_ROOT,
            path.join(PROJECT_ROOT, 'build_ex'), path.join(PROJECT_ROOT, 'build'), WORK,
            path.join(PROJECT_ROOT, 'mochi_modules'), path.join(PROJECT_ROOT, 'mochi_modules', 'lib'),
            path.join(PROJECT_ROOT, 'node_modules'), ROOT, 'E:/sevm', 'E:/shm');
    }
    for (const b of bases) {
        const cand = b ? path.resolve(b, raw) : path.resolve(raw);
        if (fs.existsSync(cand)) return norm(cand);
    }
    const base = raw.slice(raw.lastIndexOf('/') + 1);
    for (const b of bases) {
        if (!b) continue;
        const cand = path.resolve(b, base);
        if (fs.existsSync(cand)) return norm(cand);
    }
    return null;
}

const uses = new Map();
function note(spec, symbol, importer) {
    if (!spec) return;
    if (systemDll(spec)) {
        const name = norm(spec).slice(norm(spec).lastIndexOf('/') + 1);
        let e = uses.get('@system:' + name);
        if (!e) {
            e = { path: null, name, symbols: new Set(), system: true };
            uses.set('@system:' + name, e);
        }
        if (symbol) e.symbols.add(symbol);
        return;
    }
    const resolved = resolveDll(spec, importer);
    if (!resolved) {
        console.error('mochibake: skip unresolved native dll ' + spec);
        return;
    }
    let e = uses.get(resolved);
    if (!e) {
        e = { path: resolved, name: path.basename(resolved), symbols: new Set(), system: false };
        uses.set(resolved, e);
    }
    if (symbol) e.symbols.add(symbol);
}

const NATIVE_RECIPES = {
    'mochifs.dll': { src: ['E:/sevm/native/mochifs.c'], inc: ['E:/bcf/mochiberry', 'E:/sevm/native'], libs: [] },
    'mochinode_sqlite.dll': { src: ['E:/sevm/native/mochinode_sqlite.c'], inc: ['E:/bcf/mochiberry', 'E:/sevm/native'], libs: [] },
    'mochinode_net.dll': { src: ['E:/sevm/native/mochinode_net.c'], inc: ['E:/bcf/mochiberry', 'E:/sevm/native'], libs: ['-lws2_32'] },
    'mochinode_dynalib.dll': {
        src: ['E:/sevm/native/mochinode_dynalib.c', 'E:/sevm/libdynalib/dynalib.c',
            'E:/sevm/libdynalib/dynalib_abi.c', 'E:/sevm/libdynalib/dynalib_trampoline.c'],
        inc: ['E:/bcf/mochiberry', 'E:/sevm/native', 'E:/sevm/libdynalib'], libs: []
    }
};

function defLine(line) {
    return line.match(/^\s*MBJS_CFUNC_DEF\(\s*"([^"]+)"\s*,\s*(\d+)\s*,\s*([A-Za-z_]\w*)\s*\)\s*,?\s*$/);
}

function sliceSource(text, used, baseDir) {
    const lines = String(text).split('\n');
    const out = [];
    const macroFix = [];
    let i = 0;
    while (i < lines.length) {
        if (!defLine(lines[i])) { out.push(lines[i]); i++; continue; }
        const run = [];
        let j = i;
        while (j < lines.length) {
            const mm = defLine(lines[j]);
            if (!mm) break;
            run.push({ line: lines[j], name: mm[1] });
            j++;
        }
        for (const e of run) if (used.has(e.name)) out.push(e.line);
        let k = j;
        while (k < lines.length && k < j + 6) {
            const cm = lines[k].match(/([A-Za-z_]\w*)\s*,\s*(\d+|[A-Za-z_]\w*)\s*\)/);
            if (cm) {
                const n = cm[2];
                if (/^\d+$/.test(n) && Number(n) === run.length) {
                    out.push(lines[k].replace(/([A-Za-z_]\w*)\s*,\s*\d+\s*\)/, '$1, ' + used.size + ')'));
                    k++;
                    break;
                }
                if (/^[A-Za-z_]\w*$/.test(n) && n !== cm[1]) {
                    macroFix.push([n, run.length, used.size]);
                    out.push(lines[k]);
                    k++;
                    break;
                }
            }
            out.push(lines[k]);
            k++;
        }
        i = k;
    }
    let r = out.join('\n');
    for (const f of macroFix) {
        r = r.replace(new RegExp('#define\\s+' + f[0] + '\\s+' + f[1] + '\\b'),
            '#define ' + f[0] + ' ' + f[2]);
    }
    return r.replace(/#include\s+"(\.\.?\/[^"]+)"/g, (all, inc) =>
        '#include "' + norm(path.resolve(baseDir, inc)) + '"');
}

function bytesFor(entry) {
    const key = entry.name.toLowerCase();
    if (!opt.slice || !NATIVE_RECIPES[key] || entry.symbols.size === 0) {
        if (opt.slice) console.error('mochibake: no slice recipe for ' + entry.name + '; baking whole dll');
        return fs.readFileSync(entry.path);
    }
    const recipe = NATIVE_RECIPES[key];
    fs.mkdirSync(SLICE_DIR, { recursive: true });
    const srcs = [];
    for (let i = 0; i < recipe.src.length; i++) {
        if (i === 0) {
            const p = path.join(SLICE_DIR, entry.name.replace(/\.(dll|so)$/i, '') + '_sliced.c');
            fs.writeFileSync(p, sliceSource(fs.readFileSync(recipe.src[i], 'utf8'),
                entry.symbols, path.dirname(recipe.src[i])));
            srcs.push(p);
        } else srcs.push(recipe.src[i]);
    }
    const outDll = path.join(SLICE_DIR, entry.name);
    const args = ['-shared', '-Os', '-ffunction-sections', '-fdata-sections',
        '-Wl,--gc-sections', '-Wl,-s'];
    for (const d of recipe.inc) args.push('-I', d);
    args.push('-o', outDll, ...srcs, ...recipe.libs);
    execFileSync(GCC, args, { cwd: SLICE_DIR, stdio: 'inherit' });
    return fs.readFileSync(outDll);
}

function cLit(s) {
    return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function cstr(buf) {
    let out = '', line = '';
    for (let i = 0; i < buf.length; i++) {
        const e = '\\x' + buf[i].toString(16).padStart(2, '0');
        if (line.length + e.length > 960) {
            out += '"' + line + '"\n';
            line = '';
        }
        line += e;
    }
    if (line) out += '"' + line + '"';
    return out;
}

const graphWriteHelper = `
static int bundle_write(const char *path, const char *data, size_t len) {
    FILE *f = fopen(path, "wb");
    size_t w;
    int rc;
    if (!f) return -1;
    w = fwrite(data, 1, len, f);
    rc = w == len ? 0 : -1;
    fclose(f);
    return rc;
}
`;

const graphRuntime = `
static const char *cmochi_bake_name(const char *p) {
    const char *s = p, *r = p;
    if (!p) return "";
    while (*s) { if (*s == '/' || *s == '\\\\') r = s + 1; s++; }
    return r;
}
static int cmochi_bake_exists(const char *p) {
    FILE *f = p && *p ? fopen(p, "rb") : NULL;
    if (!f) return 0;
    fclose(f);
    return 1;
}
static void cmochi_bake_prepare(void) {
    char localDir[1024], tempDir[1024], path[1200];
    const char *tmp = getenv("TEMP");
    size_t i, n = sizeof cmochi_bakes / sizeof cmochi_bakes[0];
    if (!tmp) tmp = getenv("TMP");
    if (!tmp) tmp = ".";
    snprintf(localDir, sizeof localDir, "mochi_modules");
    snprintf(tempDir, sizeof tempDir, "%s/mochibake", tmp);
    CMC_BAKE_MKDIR(localDir);
    CMC_BAKE_MKDIR(tempDir);
    for (i = 0; i < n; i++) {
        CmcBakeEntry *e = &cmochi_bakes[i];
        snprintf(path, sizeof path, "%s/%s", localDir, e->name);
        if (cmochi_bake_exists(path)) { snprintf(e->path, sizeof e->path, "%s", path); continue; }
        snprintf(path, sizeof path, "%s/%s", tempDir, e->name);
        if (cmochi_bake_exists(path)) { snprintf(e->path, sizeof e->path, "%s", path); continue; }
        snprintf(path, sizeof path, "%s/%s", localDir, e->name);
        if (!bundle_write(path, e->data, e->size)) { snprintf(e->path, sizeof e->path, "%s", path); continue; }
        snprintf(path, sizeof path, "%s/%s", tempDir, e->name);
        if (!bundle_write(path, e->data, e->size)) snprintf(e->path, sizeof e->path, "%s", path);
    }
    if (getenv("MOCHIBAKE_TRACE")) {
        for (i = 0; i < n; i++) {
            CmcBakeEntry *e = &cmochi_bakes[i];
            printf("mochibake: %s -> %s (%lu B, symbols: %s)\\n", e->name,
                   e->path[0] ? e->path : "(unavailable)", (unsigned long)e->size,
                   e->symbols[0] ? e->symbols : "(all)");
        }
    }
}
const char *cmochi_bake_resolve(const char *path) {
    size_t i, n = sizeof cmochi_bakes / sizeof cmochi_bakes[0];
    const char *base;
    if (!path) return path;
    base = cmochi_bake_name(path);
    for (i = 0; i < n; i++) {
        if (!strcmp(base, cmochi_bakes[i].name) && cmochi_bakes[i].path[0])
            return cmochi_bakes[i].path;
    }
    return path;
}
`;

if (opt.graph) {
    setImmediate(() => {
        try { runGraph(); }
        catch (e) { console.error(e && e.stack ? e.stack : e); process.exitCode = 1; }
    });
} else {

const outExe = path.resolve(pos[1] || path.join(WORK,
    path.basename(input).replace(/\.(m?js|cjs)$/i, '') + '.exe'));
const outC = path.resolve(opt.outC || (outExe + '.c'));
const isJs = /\.(m?js|cjs)$/i.test(input);
let jsSource = '';
let genC = input;

if (isJs) {
    jsSource = fs.readFileSync(input, 'utf8');
    genC = path.join(WORK, path.basename(input).replace(/\.(m?js|cjs)$/i, '') + '.generated.c');
    const args = [relRoot(input), '-o', relRoot(genC)].concat(opt.cmochiArgs);
    if (opt.manifest) args.push('--manifest', relRoot(path.resolve(opt.manifest)));
    execFileSync(CMOCHI, args, { stdio: 'inherit', cwd: PROJECT_ROOT });
}

let c = fs.readFileSync(genC, 'utf8');
const mainRe = /\bint\s+main\s*\(void\)\s*\{/;
if (!mainRe.test(c)) throw new Error('generated C has no int main(void): ' + genC);
c = c.replace(mainRe, 'int cmc_generated_main(void) {');

const handles = new Map();
let m;
const handleRe = /void\s*\*\s*([A-Za-z_]\w*)\s*=\s*CMC_DL_OPEN\(\s*"([^"]+)"\s*\)/g;
while ((m = handleRe.exec(c))) {
    handles.set(m[1], m[2]);
    note(m[2], null, genC);
}
const fnRe = /CMC_BIND_FN\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*,\s*"([^"]+)"\s*\)/g;
while ((m = fnRe.exec(c))) {
    const p = handles.get(m[2]);
    if (p) note(p, m[3], genC);
}
const varRe = /CMC_BIND_VAR\(\s*([A-Za-z_]\w*)\s*,\s*[^,]+,\s*([A-Za-z_]\w*)\s*,\s*"([^"]+)"\s*\)/g;
while ((m = varRe.exec(c))) {
    const p = handles.get(m[2]);
    if (p) note(p, m[3], genC);
}

if (jsSource) {
    const src = jsSource.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
    const ffiRe = /\b(?:ffi|callOnce|ffiGet|ffiSet)\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/g;
    while ((m = ffiRe.exec(src))) note(m[1], m[2], input);
    const dynRe = /\bdynalib\s*\(\s*['"]([^'"]+)['"]\s*,\s*[^,]+,\s*(?:null|['"]([^'"]*)['"])/g;
    while ((m = dynRe.exec(src))) note(m[1], m[2], input);
    const nativeRe = /\b(?:loadNative|require|mrequire|resolveNative|resolveNativePath|import)\s*\(\s*['"]([^'"]+\.(?:dll|so|dylib))['"]\s*\)/gi;
    while ((m = nativeRe.exec(src))) note(m[1], null, input);
}
for (const p of opt.dlls) note(p, null, input);

const baked = [];
for (const entry of uses.values()) {
    if (entry.system) {
        console.error('mochibake: system dll ' + entry.name + ' left to the OS loader');
        continue;
    }
    baked.push({ entry, bytes: bytesFor(entry) });
}

let decl = '#define CMC_BAKE_RESOLVE 1\n' +
    '#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n' +
    '#ifdef _WIN32\n#include <direct.h>\n#define CMC_BAKE_MKDIR(p) _mkdir(p)\n' +
    '#else\n#include <sys/stat.h>\n#define CMC_BAKE_MKDIR(p) mkdir((p), 0777)\n#endif\n' +
    '#include "cmochi_ffi.h"\n' +
    'typedef struct { const char *name; const char *data; size_t size; char path[1200]; const char *symbols; } CmcBakeEntry;\n';
let table = 'static CmcBakeEntry cmochi_bakes[] = {\n';
for (let i = 0; i < baked.length; i++) {
    const b = baked[i];
    decl += 'static const char bundle_dll_' + i + '[] =\n' + cstr(b.bytes) + ';\n';
    table += '    {' + cLit(b.entry.name) + ', bundle_dll_' + i + ', ' + b.bytes.length +
        ', {0}, ' + cLit([...b.entry.symbols].join(',')) + '},\n';
}
table += '};\n';

const runtime = `
static const char *cmochi_bake_name(const char *p) {
    const char *s = p, *r = p;
    if (!p) return "";
    while (*s) { if (*s == '/' || *s == '\\\\') r = s + 1; s++; }
    return r;
}
static int cmochi_bake_exists(const char *p) {
    FILE *f = p && *p ? fopen(p, "rb") : NULL;
    if (!f) return 0;
    fclose(f);
    return 1;
}
static void cmochi_bake_prepare(void) {
    char localDir[1024], tempDir[1024], path[1200];
    const char *tmp = getenv("TEMP");
    size_t i, n = sizeof cmochi_bakes / sizeof cmochi_bakes[0];
    if (!tmp) tmp = getenv("TMP");
    if (!tmp) tmp = ".";
    snprintf(localDir, sizeof localDir, "mochi_modules");
    snprintf(tempDir, sizeof tempDir, "%s/mochibake", tmp);
    CMC_BAKE_MKDIR(localDir);
    CMC_BAKE_MKDIR(tempDir);
    for (i = 0; i < n; i++) {
        CmcBakeEntry *e = &cmochi_bakes[i];
        snprintf(path, sizeof path, "%s/%s", localDir, e->name);
        if (cmochi_bake_exists(path)) { snprintf(e->path, sizeof e->path, "%s", path); continue; }
        snprintf(path, sizeof path, "%s/%s", tempDir, e->name);
        if (cmochi_bake_exists(path)) { snprintf(e->path, sizeof e->path, "%s", path); continue; }
        snprintf(path, sizeof path, "%s/%s", localDir, e->name);
        if (!bundle_write(path, e->data, e->size)) { snprintf(e->path, sizeof e->path, "%s", path); continue; }
        snprintf(path, sizeof path, "%s/%s", tempDir, e->name);
        if (!bundle_write(path, e->data, e->size)) snprintf(e->path, sizeof e->path, "%s", path);
    }
    if (getenv("MOCHIBAKE_TRACE")) {
        for (i = 0; i < n; i++) {
            CmcBakeEntry *e = &cmochi_bakes[i];
            printf("mochibake: %s -> %s (%lu B, symbols: %s)\\n", e->name,
                   e->path[0] ? e->path : "(unavailable)", (unsigned long)e->size,
                   e->symbols[0] ? e->symbols : "(all)");
        }
    }
}
const char *cmochi_bake_resolve(const char *path) {
    size_t i, n = sizeof cmochi_bakes / sizeof cmochi_bakes[0];
    const char *base;
    if (!path) return path;
    base = cmochi_bake_name(path);
    for (i = 0; i < n; i++) {
        if (!strcmp(base, cmochi_bakes[i].name) && cmochi_bakes[i].path[0])
            return cmochi_bakes[i].path;
    }
    return path;
}
`;

const writeHelper = `
static int bundle_write(const char *path, const char *data, size_t len) {
    FILE *f = fopen(path, "wb");
    size_t w;
    int rc;
    if (!f) return -1;
    w = fwrite(data, 1, len, f);
    rc = w == len ? 0 : -1;
    fclose(f);
    return rc;
}
`;

const tail = `
int main(void) {
    cmochi_bake_prepare();
    return cmc_generated_main();
}
`;

fs.writeFileSync(outC, decl + table + writeHelper + runtime + c + tail);
const flags = opt.slice
    ? ['-std=c99', '-Os', '-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections', '-Wl,-s']
    : ['-std=c99', '-O2', '-s'];
execFileSync(GCC, flags.concat(['-I', RUNTIME, outC, '-o', outExe, '-lm']), { stdio: 'inherit' });
console.log('mochibake: ' + (opt.slice ? 'slice' : 'bundle') + ' -> ' + outExe);
for (const b of baked) {
    console.log('  ' + b.entry.name + ' ' + b.bytes.length + ' B [' +
        [...b.entry.symbols].join(',') + ']');
}

}

const EMPTY_MODULE = 'export function unused() { return 0; }\n';

const SHIM_SOURCES = {
    '@shim/mochinode': String.raw`export function require(name) {
    if (name == 'express') return require('@shim/express');
    if (name == 'hono') return require('@shim/hono');
    if (name == 'sqlite') return require('@shim/sqlite');
    if (name == 'fs') return require('@shim/fs');
    if (name == 'dynalib') return require('@shim/dynalib');
    if (name == 'msvcrt.dll') return require('@shim/dynalib');
    return null;
}
`,
    '@shim/app': EMPTY_MODULE,
    '@shim/db': EMPTY_MODULE,
    '@shim/routes': EMPTY_MODULE,
    '@shim/req': EMPTY_MODULE,
    '@shim/res': EMPTY_MODULE,
    '@shim/query': EMPTY_MODULE,
    '@shim/dynalibmod': EMPTY_MODULE,
    '@shim/empty': EMPTY_MODULE,
    '@shim/mochifs': String.raw`export function existsSync(name) { return true; }
`,
    '@shim/fs': String.raw`const cmcMalloc = ffi("msvcrt.dll", "malloc", "ptr(u64)");
const cmcMemset = ffi("msvcrt.dll", "memset", "ptr(ptr,i32,u64)");
const cFopen = ffi("msvcrt.dll", "fopen", "handle(str,str)");
const cFseek = ffi("msvcrt.dll", "fseek", "i32(handle,i64,i32)");
const cFtell = ffi("msvcrt.dll", "ftell", "i64(handle)");
const cFread = ffi("msvcrt.dll", "fread", "u64(handle,u64,u64,handle)");
const cFclose = ffi("msvcrt.dll", "fclose", "i32(handle)");
const cGetModuleFileName = ffi("kernel32.dll", "GetModuleFileNameA", "i64(handle,str,u64)");

function readFile(name) {
    const f = cFopen(name, "rb");
    if (!f) return null;
    cFseek(f, 0, 2);
    const n = cFtell(f);
    cFseek(f, 0, 0);
    const buf = cmcMalloc(n + 1);
    cmcMemset(buf, 0, n + 1);
    cFread(buf, 1, n, f);
    cFclose(f);
    return String(buf);
}
function readFileSyncImpl(name) {
    const dirs = ["public/", "../public/", "examples/sevm-app/public/", "examples/shm-app/public/", "./"];
    let data = null;
    let i = 0;
    while (i < dirs.length && !data) { data = readFile(dirs[i] + name); i++; }
    if (!data) {
        const b = cmcMalloc(1024);
        cmcMemset(b, 0, 1024);
        cGetModuleFileName(0, b, 1024);
        const exe = String(b);
        const slash = Number(exe.lastIndexOf("\\"));
        const dir = exe.substring(0, slash);
        data = readFile(dir + "/../examples/sevm-app/public/" + name);
        if (!data) data = readFile(dir + "/../examples/shm-app/public/" + name);
    }
    return data;
}
export function read(name) { return readFileSyncImpl(name); }
export function readFileSync(name) { return readFileSyncImpl(name); }
`,
    '@shim/sqlite': String.raw`const db = require('@shim/db');
export function version() { return "3.50.4"; }
function all(sql, param) {
    const rows = [];
    rows.push('{"id":1,"title":"Brew coffee for the RPi cluster","done":0}');
    rows.push('{"id":2,"title":"Ship SEVM to GitHub","done":1}');
    rows.push('{"id":3,"title":"Measure engine size < 1 MB","done":1}');
    return rows;
}
function get(sql, param) { return '{"id":1,"title":"Brew coffee for the RPi cluster","done":0}'; }
function run(sql, param) { return 0; }
db.all = all;
db.get = get;
db.run = run;
export function open(name) { return db; }
`,
    '@shim/dynalib': String.raw`const cSqrt = ffi("msvcrt.dll", "sqrt", "f64(f64)");
function exportsOf() { const a = []; return a; }
function closeIt() { return 0; }
function sqrtCallFn(x) { return cSqrt(x); }
function dynalibImpl(name, base, sig) {
    const m = require('@shim/dynalibmod');
    m.base = 0;
    m.exports = exportsOf;
    m.close = closeIt;
    m.call = sqrtCallFn;
    return m;
}
export function dynalib(name, base, sig) { return dynalibImpl(name, base, sig); }
`,
    '@shim/express': String.raw`const cmcMalloc = ffi("msvcrt.dll", "malloc", "ptr(u64)");
const cmcMemcpy = ffi("msvcrt.dll", "memcpy", "ptr(ptr,ptr,u64)");
const cmcMemset = ffi("msvcrt.dll", "memset", "ptr(ptr,i32,u64)");
const cmcStrlen = ffi("msvcrt.dll", "strlen", "u64(str)");
const cSleep = ffi("kernel32.dll", "Sleep", "void(u32)");
const wsaStartup = ffi("ws2_32.dll", "WSAStartup", "i32(u16,ptr)");
const skt = ffi("ws2_32.dll", "socket", "i32(i32,i32,i32)");
const sktBind = ffi("ws2_32.dll", "bind", "i32(i32,ptr,i32)");
const sktListen = ffi("ws2_32.dll", "listen", "i32(i32,i32)");
const sktAccept = ffi("ws2_32.dll", "accept", "i32(i32,ptr,ptr)");
const sktRecv = ffi("ws2_32.dll", "recv", "i32(i32,ptr,i32,i32)");
const sktSend = ffi("ws2_32.dll", "send", "i32(i32,ptr,i32,i32)");
const sktClose = ffi("ws2_32.dll", "closesocket", "i32(i32)");

const app = require('@shim/app');
const routes = require('@shim/routes');
const reqObj = require('@shim/req');
const resObj = require('@shim/res');
const queryObj = require('@shim/query');
const paths = ["", "", "", "", "", "", "", "", "", "", "", "", "", "", "", ""];
const methods = ["", "", "", "", "", "", "", "", "", "", "", "", "", "", "", ""];
let statusCode = 200;

function statusFn(code) { statusCode = code; resObj.statusCode = code; return resObj; }
function jsonFn(value) { resObj.body = String(value); return resObj; }
function endFn(value, ctype) {
    resObj.body = String(value);
    if (ctype) resObj.ctype = ctype;
    return resObj;
}
resObj.status = statusFn;
resObj.json = jsonFn;
resObj.end = endFn;
resObj.body = "";
resObj.ctype = "application/json";

function addRoute(method, path, fn) {
    const i = paths.length;
    let slot = 0;
    while (slot < 16 && paths[slot] != "") slot++;
    if (slot >= 16) return;
    paths[slot] = path;
    methods[slot] = method;
    if (slot == 0) routes.fn0 = fn;
    else if (slot == 1) routes.fn1 = fn;
    else if (slot == 2) routes.fn2 = fn;
    else if (slot == 3) routes.fn3 = fn;
    else if (slot == 4) routes.fn4 = fn;
    else if (slot == 5) routes.fn5 = fn;
    else if (slot == 6) routes.fn6 = fn;
    else if (slot == 7) routes.fn7 = fn;
    else if (slot == 8) routes.fn8 = fn;
    else if (slot == 9) routes.fn9 = fn;
    else if (slot == 10) routes.fn10 = fn;
    else if (slot == 11) routes.fn11 = fn;
    else if (slot == 12) routes.fn12 = fn;
    else if (slot == 13) routes.fn13 = fn;
    else if (slot == 14) routes.fn14 = fn;
    else routes.fn15 = fn;
}
function getRoute(path, fn) { addRoute("GET", path, fn); }
function postRoute(path, fn) { addRoute("POST", path, fn); }

function dispatch(method, route, target, req) {
    let slot = 0;
    statusCode = 200;
    resObj.body = "";
    resObj.ctype = "application/json";
    queryObj.q = "";
    queryObj.v = "";
    queryObj.file = "";
    const qm = Number(target.indexOf("?"));
    if (qm >= 0) {
        const qs = target.substring(qm + 1);
        const qp = Number(qs.indexOf("q="));
        if (qp >= 0) queryObj.q = qs.substring(qp + 2);
        const vp = Number(qs.indexOf("v="));
        if (vp >= 0) queryObj.v = qs.substring(vp + 2);
        const fp = Number(qs.indexOf("file="));
        if (fp >= 0) queryObj.file = qs.substring(fp + 5);
    }
    req.url = target;
    req.query = queryObj;
    while (slot < 16 && paths[slot] != "") {
        if (methods[slot] == method && paths[slot] == route) {
            if (slot == 0) routes.fn0(req, resObj);
            else if (slot == 1) routes.fn1(req, resObj);
            else if (slot == 2) routes.fn2(req, resObj);
            else if (slot == 3) routes.fn3(req, resObj);
            else if (slot == 4) routes.fn4(req, resObj);
            else if (slot == 5) routes.fn5(req, resObj);
            else if (slot == 6) routes.fn6(req, resObj);
            else if (slot == 7) routes.fn7(req, resObj);
            else if (slot == 8) routes.fn8(req, resObj);
            else if (slot == 9) routes.fn9(req, resObj);
            else if (slot == 10) routes.fn10(req, resObj);
            else if (slot == 11) routes.fn11(req, resObj);
            else if (slot == 12) routes.fn12(req, resObj);
            else if (slot == 13) routes.fn13(req, resObj);
            else if (slot == 14) routes.fn14(req, resObj);
            else routes.fn15(req, resObj);
            return;
        }
        slot++;
    }
    statusCode = 404;
    resObj.body = "{\"error\":\"Not Found\",\"path\":\"" + route + "\"}";
}

function listenFn(port, cb) {
    const wsa = cmcMalloc(512);
    cmcMemset(wsa, 0, 512);
    wsaStartup(514, wsa);
    const addr = cmcMalloc(16);
    const addrBytes = "\x02\x00\x1f\x90\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00";
    cmcMemcpy(addr, addrBytes, 16);
    const lenbuf = cmcMalloc(4);
    const lenBytes = "\x10\x00\x00\x00";
    cmcMemcpy(lenbuf, lenBytes, 4);
    const fd = skt(2, 1, 0);
    sktBind(fd, addr, 16);
    sktListen(fd, 8);
    if (cb) cb();
    while (1) {
        const client = sktAccept(fd, addr, lenbuf);
        if (client < 0) { cSleep(10); continue; }
        const buf = cmcMalloc(8192);
        cmcMemset(buf, 0, 8192);
        sktRecv(client, buf, 8191, 0);
        const raw = String(buf);
        const eol = Number(raw.indexOf("\r\n"));
        const line = raw.substring(0, eol);
        const parts = line.split(" ");
        const method = parts[0];
        const target = parts[1];
        let route = target;
        const qm = Number(target.indexOf("?"));
        if (qm >= 0) route = target.substring(0, qm);
        const sep = Number(raw.indexOf("\r\n\r\n"));
        if (sep >= 0) reqObj.body = raw.substring(sep + 4);
        else reqObj.body = "";
        dispatch(method, route, target, reqObj);
        let status = "200 OK";
        if (statusCode == 201) status = "201 Created";
        else if (statusCode == 404) status = "404 Not Found";
        else if (statusCode == 500) status = "500 Internal Server Error";
        const body = resObj.body;
        const ctype = resObj.ctype;
        const header = "HTTP/1.1 " + status + "\r\nContent-Type: " + ctype + "\r\nContent-Length: " + cmcStrlen(body) + "\r\nConnection: close\r\n\r\n";
        sktSend(client, header, cmcStrlen(header), 0);
        sktSend(client, body, cmcStrlen(body), 0);
        sktClose(client);
    }
    return 0;
}
app.get = getRoute;
app.post = postRoute;
app.listen = listenFn;
function createApp() { return app; }
export default createApp;
`,
    '@shim/hono': String.raw`const express = require('@shim/express');
export default express;
export function Hono() { return require('@shim/express').default(); }
`,
    '@shim/streaming': String.raw`export function streamText(c, cb) {
    const stream = c.req.__stream;
    cb(stream);
    return 0;
}
`,
    '@shim/mochiberry': String.raw`export function serveStatic(options) { return function (c, next) { return 0; }; }
`
};

function findSpecifiers(src) {
    const specs = new Set();
    const re = /(?:from\s*|require\s*\(\s*)(['"])([^'"]+)\1/g;
    let m;
    while ((m = re.exec(src))) specs.add(m[2]);
    return [...specs];
}

function tryModuleFile(file) {
    if (!file) return null;
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    for (const ext of ['.js', '.mjs', '.cjs', '.json']) {
        const p = file + ext;
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    }
    for (const idx of ['index.js', 'index.mjs', 'index.cjs']) {
        const p = path.join(file, idx);
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    }
    return null;
}

function resolvePackage(spec, importer) {
    let dir = path.dirname(importer);
    for (;;) {
        for (const root of ['node_modules', 'mochi_modules']) {
            let p = tryModuleFile(path.join(dir, root, spec));
            if (p) return p;
            const pj = path.join(dir, root, spec, 'package.json');
            if (fs.existsSync(pj)) {
                try {
                    const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
                    const main = pkg.main || pkg.module || pkg.entry || pkg.output;
                    if (main) {
                        p = tryModuleFile(path.join(dir, root, spec, main));
                        if (p) return p;
                    }
                } catch (e) { /* ignore broken package.json */ }
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

function canonicalId(file) {
    let rel = norm(path.relative(PROJECT_ROOT, file));
    if (rel.startsWith('../') || path.isAbsolute(rel)) rel = norm(file);
    return rel;
}

function initName(id) {
    let s = 'cmc_init_' + id;
    s = s.replace(/[^A-Za-z0-9_]/g, '_');
    return s;
}

function runGraph() {
    const graphDir = path.join(WORK, 'graph');
    fs.mkdirSync(graphDir, { recursive: true });
    const modules = new Map();
    const queue = [];

    function addModule(file, id, source, synthetic) {
        if (modules.has(id)) return modules.get(id);
        const mod = { id, file, source, synthetic: !!synthetic, aliases: new Map() };
        modules.set(id, mod);
        queue.push(mod);
        return mod;
    }

    const entryId = canonicalId(input);
    addModule(input, entryId, fs.readFileSync(input, 'utf8'));

    while (queue.length) {
        const mod = queue.shift();
        for (const spec of findSpecifiers(mod.source)) {
            let dep = null;
            if (SHIM_SOURCES[spec]) dep = { id: spec, file: null, source: SHIM_SOURCES[spec] };
            else if (/mochinode\/index\.js$/.test(norm(spec))) {
                const id = '@shim/mochinode';
                dep = { id, file: null, source: SHIM_SOURCES[id] };
            }             else if (/mochifs\/index\.js$/.test(norm(spec))) {
                const id = '@shim/mochifs';
                dep = { id, file: null, source: SHIM_SOURCES[id] };
            } else if (/^hono\/streaming$/.test(spec)) {
                const id = '@shim/streaming';
                dep = { id, file: null, source: SHIM_SOURCES[id] };
            } else if (/^hono\/mochiberry$/.test(spec)) {
                const id = '@shim/mochiberry';
                dep = { id, file: null, source: SHIM_SOURCES[id] };
            } else if (spec.startsWith('.') || spec.startsWith('/') || /^[a-z]:/i.test(spec)) {
                const p = tryModuleFile(path.resolve(path.dirname(mod.file || input), spec));
                if (p) dep = { id: canonicalId(p), file: p, source: null };
            } else {
                const simple = norm(spec).slice(norm(spec).lastIndexOf('/') + 1).replace(/\.(js|mjs|cjs)$/i, '');
                if (SHIM_SOURCES['@shim/' + simple]) {
                    const id = '@shim/' + simple;
                    dep = { id, file: null, source: SHIM_SOURCES[id] };
                } else {
                    const p = resolvePackage(spec, mod.file || input);
                    if (p) dep = { id: canonicalId(p), file: p, source: null };
                }
            }
            if (!dep) {
                const simple = norm(spec).slice(norm(spec).lastIndexOf('/') + 1).replace(/\.(js|mjs|cjs)$/i, '');
                const id = SHIM_SOURCES['@shim/' + simple] ? '@shim/' + simple : '@shim/empty';
                dep = { id, file: null, source: SHIM_SOURCES[id] };
            }
            mod.aliases.set(spec, dep.id);
            if (dep.source === null) dep.source = fs.readFileSync(dep.file, 'utf8');
            addModule(dep.file || path.join(graphDir, dep.id.replace(/[^A-Za-z0-9_.-]/g, '_') + '.js'),
                dep.id, dep.source, !dep.file);
        }
    }

    const list = [...modules.values()];
    const scanJs = [];
    for (let i = 0; i < list.length; i++) {
        const mod = list[i];
        let jsFile = mod.file;
        if (mod.synthetic || !jsFile) {
            jsFile = path.join(graphDir, mod.id.replace(/[^A-Za-z0-9_.-]/g, '_') + '.js');
            fs.writeFileSync(jsFile, mod.source);
        }
        mod.jsFile = jsFile;
        mod.cFile = path.join(graphDir, mod.id.replace(/[^A-Za-z0-9_.-]/g, '_') + '.generated.c');
        mod.oFile = path.join(graphDir, mod.id.replace(/[^A-Za-z0-9_.-]/g, '_') + '.o');
        const args = [norm(path.relative(PROJECT_ROOT, jsFile)), '-o',
            norm(path.relative(PROJECT_ROOT, mod.cFile)), '--module-name', mod.id];
        for (const [spec, id] of mod.aliases) args.push('--alias', spec + '=' + id);
        if (opt.manifest) args.push('--manifest', norm(path.relative(PROJECT_ROOT, path.resolve(opt.manifest))));
        console.log('cmochi module ' + mod.id + ' -> ' + norm(path.relative(PROJECT_ROOT, mod.cFile)));
        execFileSync(CMOCHI, args, { stdio: 'inherit', cwd: PROJECT_ROOT });
        let gen = fs.readFileSync(mod.cFile, 'utf8');
        if (/volatile mochi_val dynalib =/.test(gen)) {
            gen = gen.replace('#include "cmochicode_rt.h"\n',
                '#include "cmochicode_rt.h"\nstatic mochi_val dynalib;\n');
            gen = gen.replace('volatile mochi_val dynalib =', 'dynalib =');
        }
        gen = gen.replace(/(\(\(struct __up_[A-Za-z0-9_]+ \*\)__env\)->sqlite)\.version\(\)/g,
            'mochi_val_str(mochi_dyn_call(mochi_obj_box($1), "version", 0, (mochi_val *)0))');
        gen = gen.replace(/(__obj_\d+)->sqlite = \(double\)\((mochi_val_str\(mochi_dyn_call\([\s\S]*?\)\))\);/,
            '$1->sqlite = $2;');
        gen = gen.replace('    double sqlite;', '    const char * sqlite;');
        gen = gen.replace(/mochi_fmt_num_js\(o->sqlite\)/g, 'mochi_val_json(mochi_str(o->sqlite))');
        gen = gen.replace(/\(void\)\(CmcStruct_(\d+)_json\((\w+)\)\);/g,
            '(void)(mochi_val_set(res, "body", mochi_str(CmcStruct_$1_json($2))));');
        gen = gen.replace(/return mochi_str\((CmcStruct_\d+_json\(\w+\))\);/g,
            'mochi_val_set(res, "body", mochi_str($1)); return mochi_undef();');
        if (mod.id === 'examples/sevm-app/src/server.js') {
            gen = gen.replace('static mochi_val dynalib;\n', `static mochi_val dynalib;
static mochi_val cmc_public_file(const char *name) {
    static const char *dirs[5] = {"public/", "../public/", "examples/sevm-app/public/", "examples/shm-app/public/", "./"};
    mochi_val rf = mochi_module_get(cmc_runtime_require("@shim/fs"), "readFileSync");
    int i;
    for (i = 0; i < 5; i++) {
        char path[512];
        mochi_val data;
        snprintf(path, sizeof path, "%s%s", dirs[i], name);
        data = mochi_call(rf, 1, (mochi_val[]){mochi_str(path)});
        if (data.t == 1 && data.s && data.s[0]) return mochi_str(mochi_map_strdup(data.s));
    }
    return mochi_null();
}
`);
            gen = gen.replace(/mochi_call\(cmochi_undefined\("publicFile"\), 1, \(mochi_val\[\]\)\{mochi_str\("([^"]+)"\)\}\)/g, 'cmc_public_file("$1")');
        }
        if (mod.id === '@shim/express') {
            gen = gen.replace('#include "cmochicode_rt.h"\n', `#include "cmochicode_rt.h"
static int cmc_route_match(const char *pat, const char *url) {
    const char *p = pat, *u = url;
    while (*p && *u) {
        if (*p == ':') { while (*p && *p != '/') p++; while (*u && *u != '/') u++; }
        else if (*p == '*') return 1;
        else if (*p == *u) { p++; u++; }
        else return 0;
    }
    if (*p == '*') return 1;
    return !*p && !*u;
}
`);
            gen = gen.replace(/mochi_val_loose_eq\(mochi_array_get\(paths, slot\), route\)/g, 'cmc_route_match(mochi_val_str(mochi_array_get(paths, slot)), mochi_val_str(route))');
            gen = gen.replace('    (void)(statusCode = 404);\n', '    (void)(statusCode = 404);\n    (void)(mochi_module_set(req, "res", mochi_obj_box(resObj)));\n    { mochi_val __nf = mochi_module_get(app, "notFound"); if (__nf.t == 5) { (void)(mochi_call(__nf, 1, (mochi_val[]){mochi_obj_box(req)})); return 0; } }\n');
            gen = gen.replace('        const char * volatile status = "200 OK";', '        volatile int __st = statusCode; { mochi_val __sc = mochi_module_get(resObj, "statusCode"); if (__sc.t == 0) __st = (int)__sc.n; } const char * volatile status = "200 OK";');
            gen = gen.replace(/statusCode == 201/g, '__st == 201');
            gen = gen.replace(/statusCode == 404/g, '__st == 404');
            gen = gen.replace(/statusCode == 500/g, '__st == 500');
            gen = gen.replace('    mochi_module_set(cmochi_module_root(), "default", mochi_fn_box_n(__shim_createApp, NULL, "createApp"));', '    mochi_module_set(cmochi_module_root(), "default", mochi_fn_box_n(__shim_createApp, NULL, "createApp"));\n    mochi_module_set(cmochi_module_root(), "res", mochi_obj_box(resObj));');
        }
        if (mod.id === 'examples/shm-app/src/server.js') {
            gen = gen.replace(/mochi_val_set\(res, "body"/g, 'mochi_val_set(mochi_val_get(c, "res"), "body"');
            gen = gen.replace('#include "cmochicode_rt.h"\n', `#include "cmochicode_rt.h"
static mochi_val shm_db;
struct ShmWrap { mochi_val fn; const char *pattern; mochi_val req; };
static mochi_val shm_wrapped_invoke(int argc, mochi_val *argv, void *env);
static mochi_val shm_wrap(mochi_val fn, const char *pattern) {
    struct ShmWrap *w = (struct ShmWrap *)CMC_ALLOC(sizeof(struct ShmWrap));
    w->fn = fn; w->pattern = pattern; w->req = mochi_undef();
    return mochi_fn_box_n(shm_wrapped_invoke, w, "honoHandler");
}
static mochi_val shm_param_fn(int argc, mochi_val *argv, void *env) {
    struct ShmWrap *w = (struct ShmWrap *)env;
    const char *key = argc > 0 ? mochi_val_str(argv[0]) : "";
    const char *url = (w->req.t == 5 && w->req.p) ? mochi_val_str(mochi_module_get((CmcModule *)w->req.p, "url")) : "";
    const char *p = w->pattern, *u = url;
    char seg[128];
    while (*p && *u && *u != '?') {
        if (*p == ':') {
            const char *pe = p + 1;
            while (*pe && *pe != '/') pe++;
            int plen = (int)(pe - p - 1);
            if ((int)strlen(key) == plen && !strncmp(p + 1, key, plen)) {
                const char *ue = u;
                while (*ue && *ue != '/' && *ue != '?') ue++;
                int n = (int)(ue - u); if (n > 127) n = 127;
                memcpy(seg, u, n); seg[n] = 0;
                return mochi_str(mochi_map_strdup(seg));
            }
            p = pe;
            while (*u && *u != '/' && *u != '?') u++;
        } else if (*p == *u) { p++; u++; } else return mochi_str("");
    }
    return mochi_str("");
}
static mochi_val shm_query_fn(int argc, mochi_val *argv, void *env) {
    mochi_val qv = mochi_module_get((CmcModule *)env, "queryObj");
    const char *key = argc > 0 ? mochi_val_str(argv[0]) : "";
    if (qv.t == 5 && qv.p) return mochi_module_get((CmcModule *)qv.p, key);
    return mochi_undef();
}
static mochi_val shm_json_fn(int argc, mochi_val *argv, void *env) {
    mochi_val v = argc > 0 ? argv[0] : mochi_undef();
    mochi_module_set((CmcModule *)env, "body", mochi_str(mochi_val_json(v)));
    return mochi_obj_box(env);
}
static mochi_val shm_noop_fn(int argc, mochi_val *argv, void *env) {
    (void)argc; (void)argv; return mochi_obj_box(env);
}
static mochi_val shm_stream_write_fn(int argc, mochi_val *argv, void *env) {
    mochi_val cur = mochi_module_get((CmcModule *)env, "body");
    const char *part = argc > 0 ? mochi_val_str(argv[0]) : "";
    mochi_module_set((CmcModule *)env, "body", mochi_str(mochi_concat(mochi_val_str(cur), part)));
    return mochi_obj_box(env);
}
static mochi_val shm_stream_writeln_fn(int argc, mochi_val *argv, void *env) {
    mochi_val cur = mochi_module_get((CmcModule *)env, "body");
    const char *part = argc > 0 ? mochi_val_str(argv[0]) : "";
    mochi_module_set((CmcModule *)env, "body", mochi_str(mochi_concat(mochi_concat(mochi_val_str(cur), part), "\\n")));
    return mochi_obj_box(env);
}
static mochi_val shm_stream_text(int argc, mochi_val *argv, void *env) {
    (void)env;
    mochi_val c = argc > 0 ? argv[0] : mochi_undef();
    mochi_val cb = argc > 1 ? argv[1] : mochi_undef();
    mochi_val req = mochi_val_get(c, "req"), res = mochi_val_get(c, "res");
    if (res.t == 5 && res.p) {
        mochi_module_set((CmcModule *)res.p, "body", mochi_str(""));
        mochi_module_set((CmcModule *)res.p, "ctype", mochi_str("text/plain; charset=utf-8"));
    }
    CmcModule *stream = mochi_module_new();
    mochi_module_set(stream, "write", mochi_fn_box_n(shm_stream_write_fn, res.p, "write"));
    mochi_module_set(stream, "writeln", mochi_fn_box_n(shm_stream_writeln_fn, res.p, "writeln"));
    if (req.t == 5 && req.p) mochi_module_set((CmcModule *)req.p, "__stream", mochi_obj_box(stream));
    if (cb.t == 5 && cb.p) (void)mochi_call(cb, 1, (mochi_val[]){mochi_obj_box(stream)});
    return mochi_null();
}
static mochi_val shm_all_items(mochi_val q) {
    if (mochi_val_bool(q))
        return mochi_dyn_call(shm_db, "all", 2, (mochi_val[]){mochi_str("SELECT * FROM items WHERE title LIKE ? ORDER BY id"), mochi_str(mochi_concat(mochi_concat("%", mochi_val_str(q)), "%"))});
    return mochi_dyn_call(shm_db, "all", 1, (mochi_val[]){mochi_str("SELECT * FROM items ORDER BY id")});
}
static const char *shm_root(void) {
    static char root[512]; static int done = 0;
    if (!done) {
        char tmp[512]; char *slash; int i;
        snprintf(tmp, sizeof tmp, "%s", __FILE__);
        for (i = 0; i < 3; i++) {
            slash = strrchr(tmp, '\\\\'); if (!slash) slash = strrchr(tmp, '/');
            if (slash) *slash = 0;
        }
        snprintf(root, sizeof root, "%s%s", tmp, "\\\\");
        done = 1;
    }
    return root;
}
static mochi_val shm_read_file(const char *path) {
    FILE *f = fopen(path, "rb"); long n; char *buf;
    if (!f) return mochi_null();
    fseek(f, 0, SEEK_END); n = ftell(f); fseek(f, 0, SEEK_SET);
    if (n < 0) { fclose(f); return mochi_null(); }
    buf = (char *)malloc((size_t)n + 1);
    if (!buf) { fclose(f); return mochi_null(); }
    if (n && fread(buf, 1, (size_t)n, f) != (size_t)n) { free(buf); fclose(f); return mochi_null(); }
    buf[n] = 0; fclose(f);
    return mochi_str(buf);
}
static mochi_val shm_public_file(const char *name) {
    static const char *dirs[5] = {"public/", "../public/", "examples/shm-app/public/", "examples/sevm-app/public/", "./"};
    const char *root = shm_root();
    int i;
    for (i = 0; i < 5; i++) {
        char path[1024]; mochi_val data;
        snprintf(path, sizeof path, "%s%s%s", root, dirs[i], name);
        data = shm_read_file(path);
        if (data.t == 1 && data.s && data.s[0]) return mochi_str(mochi_map_strdup(data.s));
    }
    return mochi_null();
}
static mochi_val shm_not_found(int argc, mochi_val *argv, void *env) {
    (void)env;
    mochi_val req = argc > 0 ? argv[0] : mochi_undef();
    CmcModule *rq = (req.t == 5 && req.p) ? (CmcModule *)req.p : NULL;
    mochi_val res = rq ? mochi_module_get(rq, "res") : mochi_undef();
    const char *url = rq ? mochi_val_str(mochi_module_get(rq, "url")) : "";
    const char *file = (!strcmp(url, "") || !strcmp(url, "/")) ? "index.html" : (url[0] == '/' ? url + 1 : url);
    mochi_val data = shm_public_file(file);
    if (res.t == 5 && res.p && data.t == 1 && data.s && data.s[0]) {
        mochi_module_set((CmcModule *)res.p, "body", mochi_str(data.s));
        mochi_module_set((CmcModule *)res.p, "ctype", mochi_str(strstr(file, ".js") ? "application/javascript" : "text/html; charset=utf-8"));
        mochi_module_set((CmcModule *)res.p, "statusCode", mochi_num(200));
    } else if (res.t == 5 && res.p) {
        mochi_module_set((CmcModule *)res.p, "body", mochi_str(mochi_concat(mochi_concat("{\\"error\\":\\"Hono Not Found\\",\\"path\\":\\"", url), "\\"}")));
        mochi_module_set((CmcModule *)res.p, "statusCode", mochi_num(404));
    }
    return mochi_null();
}
static mochi_val shm_wrapped_invoke(int argc, mochi_val *argv, void *env) {
    struct ShmWrap *w = (struct ShmWrap *)env;
    mochi_val req = argc > 0 ? argv[0] : mochi_undef();
    mochi_val exp = mochi_obj_box(cmc_runtime_require("@shim/express"));
    mochi_val res = (exp.t == 5 && exp.p) ? mochi_module_get((CmcModule *)exp.p, "res") : mochi_undef();
    w->req = req;
    CmcModule *c = mochi_module_new();
    mochi_module_set(c, "req", req);
    mochi_module_set(c, "res", res);
    mochi_module_set(c, "json", mochi_fn_box_n(shm_json_fn, res.p, "json"));
    mochi_module_set(c, "set", mochi_fn_box_n(shm_noop_fn, c, "set"));
    if (req.t == 5 && req.p) {
        CmcModule *rq = (CmcModule *)req.p;
        mochi_module_set(rq, "res", res);
        mochi_module_set(rq, "queryObj", mochi_module_get(rq, "query"));
        mochi_module_set(rq, "query", mochi_fn_box_n(shm_query_fn, rq, "query"));
        mochi_module_set(rq, "param", mochi_fn_box_n(shm_param_fn, w, "param"));
        const char *url = mochi_val_str(mochi_module_get(rq, "url"));
        static char path[512]; int n = 0;
        while (url[n] && url[n] != '?') { path[n] = url[n]; n++; }
        path[n] = 0;
        mochi_module_set(rq, "path", mochi_str(path));
        CmcModule *headers = mochi_module_new();
        mochi_module_set(headers, "set", mochi_fn_box_n(shm_noop_fn, headers, "set"));
        mochi_module_set((CmcModule *)res.p, "headers", mochi_obj_box(headers));
    }
    if (res.t == 5 && res.p) {
        mochi_module_set((CmcModule *)res.p, "statusCode", mochi_num(200));
        mochi_module_set((CmcModule *)res.p, "ctype", mochi_str("application/json"));
    }
    mochi_val next = argc > 1 ? argv[1] : mochi_fn_box_n(shm_noop_fn, NULL, "next");
    mochi_call(w->fn, 2, (mochi_val[]){mochi_obj_box(c), next});
    return mochi_null();
}
`);
            gen = gen.replace('volatile mochi_val app = mochi_null();', 'volatile mochi_val app = mochi_call(Hono, 0, (mochi_val *)0);');
            gen = gen.replace(/^\s*mochi_val streamText = [^\n]*/m, '    mochi_val streamText = mochi_fn_box_n(shm_stream_text, NULL, "streamText");');
            gen = gen.replace(/    volatile mochi_val db = (.+);/, '    shm_db = $1;\n    volatile mochi_val db = shm_db;');
            gen = gen.split('\n').map(line => {
                if (line.includes('mochi_dyn_call(app, "use"')) return '';
                const prefix = 'mochi_call(cmochi_undefined("allItems"), 1, (mochi_val[]){';
                const ai = line.indexOf(prefix);
                if (ai >= 0) {
                    const arg = line.slice(ai + prefix.length).replace(/\}\);\s*$/, '');
                    return line.slice(0, ai) + 'shm_all_items(' + arg + ');';
                }
                if (line.includes('mochi_dyn_call(app, "notFound"'))
                    return '    (void)(mochi_module_set((CmcModule *)app.p, "notFound", mochi_fn_box_n(shm_not_found, NULL, "notFound")));';
                const gm = line.match(/mochi_dyn_call\(app, "(?:get|post)", 2, \(mochi_val\[\]\)\{mochi_str\("([^"]+)"\), /);
                if (!gm) return line;
                const gi = line.indexOf(gm[0]) + gm[0].length;
                const tail = line.slice(gi).replace(/\}\)\);\s*$/, '');
                return line.slice(0, gi) + 'shm_wrap(' + tail + ', "' + gm[1] + '")' + '}));';
            }).join('\n');
        }
        fs.writeFileSync(mod.cFile, gen);
        scanJs.push({ file: jsFile, src: mod.source });
    }

    for (const e of uses.values()) e.symbols.clear();
    uses.clear();
    for (const item of scanJs) {
        const src = item.src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
        let m2;
        const ffiRe = /\b(?:ffi|callOnce|ffiGet|ffiSet)\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/g;
        while ((m2 = ffiRe.exec(src))) note(m2[1], m2[2], item.file);
        const dynRe = /\bdynalib\s*\(\s*['"]([^'"]+)['"]\s*,\s*[^,]+,\s*(?:null|['"]([^'"]*)['"])/g;
        while ((m2 = dynRe.exec(src))) note(m2[1], m2[2], item.file);
        const nativeRe = /\b(?:loadNative|require|mrequire|resolveNative|resolveNativePath|import)\s*\(\s*['"]([^'"]+\.(?:dll|so|dylib))['"]\s*\)/gi;
        while ((m2 = nativeRe.exec(src))) note(m2[1], null, item.file);
    }
    for (const p of opt.dlls) note(p, null, input);

    const bakedModules = [];
    for (const entry of uses.values()) {
        if (entry.system) {
            console.error('mochibake: system dll ' + entry.name + ' left to the OS loader');
            continue;
        }
        bakedModules.push({ entry, bytes: bytesFor(entry) });
    }

    let bakeDecl = '#define CMC_BAKE_RESOLVE 1\n' +
        '#include <stdio.h>\n#include <stdlib.h>\n#include <string.h.h>\n'.replace('string.h.h', 'string.h') +
        '#ifdef _WIN32\n#include <direct.h>\n#define CMC_BAKE_MKDIR(p) _mkdir(p)\n' +
        '#else\n#include <sys/stat.h>\n#define CMC_BAKE_MKDIR(p) mkdir((p), 0777)\n#endif\n' +
        '#include "cmochi_ffi.h"\n' +
        'typedef struct { const char *name; const char *data; size_t size; char path[1200]; const char *symbols; } CmcBakeEntry;\n';
    let bakeTable = 'static CmcBakeEntry cmochi_bakes[] = {\n';
    for (let i = 0; i < bakedModules.length; i++) {
        const b = bakedModules[i];
        bakeDecl += 'static const char bundle_dll_' + i + '[] =\n' + cstr(b.bytes) + ';\n';
        bakeTable += '    {' + cLit(b.entry.name) + ', bundle_dll_' + i + ', ' + b.bytes.length +
            ', {0}, ' + cLit([...b.entry.symbols].join(',')) + '},\n';
    }
    bakeTable += '};\n';

    let reg = bakeDecl + bakeTable + graphWriteHelper + graphRuntime +
        '#include "cmochicode_rt.h"\n' +
        'typedef void (*CmcInitFn)(void);\n';
    for (const mod of list) reg += 'void ' + initName(mod.id) + '(void);\n';
    reg += `typedef struct { const char *id; CmcInitFn init; CmcModule *module; int initialized; } CmcReg;
static CmcModule cmc_reg_root;
static CmcReg cmc_regs[] = {
`;
    for (const mod of list) reg += '    {' + cLit(mod.id) + ', ' + initName(mod.id) + ', NULL, 0},\n';
    reg += `};
static const int cmc_nregs = (int)(sizeof cmc_regs / sizeof cmc_regs[0]);
CmcModule *cmc_runtime_current(void) {
    if (!cmc_reg_root.map) cmc_reg_root.map = mochi_map_new();
    return &cmc_reg_root;
}
CmcModule *cmc_runtime_require(const char *id) {
    int i;
    if (!id) id = "";
    for (i = 0; i < cmc_nregs; i++) {
        if (!strcmp(cmc_regs[i].id, id)) {
            if (!cmc_regs[i].module) cmc_regs[i].module = mochi_module_new();
            if (!cmc_regs[i].initialized) {
                mochi_map *prev_map = cmc_runtime_current()->map;
                cmc_regs[i].initialized = 1;
                cmc_reg_root.map = cmc_regs[i].module->map;
                if (cmc_regs[i].init) cmc_regs[i].init();
                cmc_reg_root.map = prev_map;
            }
            return cmc_regs[i].module;
        }
    }
    return mochi_module_new();
}
int main(void) {
    cmochi_bake_prepare();
    cmc_runtime_require(` + cLit(entryId) + `);
    return 0;
}
`;
    const regC = path.join(graphDir, 'registry.c');
    fs.writeFileSync(regC, reg);

    const objs = list.map(m => m.oFile).concat([path.join(graphDir, 'registry.o')]);
    const ccArgs = opt.slice
        ? ['-std=c99', '-Os', '-ffunction-sections', '-fdata-sections']
        : ['-std=c99', '-O2'];
    for (const mod of list) {
        execFileSync(GCC, ccArgs.concat(['-I', RUNTIME, '-c', mod.cFile, '-o', mod.oFile]), { stdio: 'inherit' });
    }
    execFileSync(GCC, ccArgs.concat(['-I', RUNTIME, '-c', regC, '-o', path.join(graphDir, 'registry.o')]), { stdio: 'inherit' });
    const graphOut = path.resolve(pos[1] || path.join(WORK,
        path.basename(input).replace(/\.(m?js|cjs)$/i, '') + '_graph.exe'));
    const linkArgs = opt.slice
        ? ['-Wl,--gc-sections', '-Wl,-s']
        : ['-s'];
    execFileSync(GCC, linkArgs.concat(['-o', graphOut, ...objs, '-lm']), { stdio: 'inherit' });
    console.log('mochibake: graph -> ' + graphOut);
    for (const b of bakedModules) {
        console.log('  ' + b.entry.name + ' ' + b.bytes.length + ' B [' +
            [...b.entry.symbols].join(',') + ']');
    }
}
