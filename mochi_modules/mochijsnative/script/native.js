import { require as mrequire, cwd } from '../mochinode/index.js';

/* The DLL resolves the MBJS_* engine ABI from the host image. A host built
   without -Wl,--export-all-symbols exports none of them and the engine only
   says "mbjs_call_module ... initialization error" -- translate that into the
   actual cause, because it is the single most common setup mistake. */
export let nativeHandle;
try {
    nativeHandle = await mrequire('mochijsnative.dll', cwd());
} catch (err) {
    const msg = String((err && err.message) || err);
    if (msg.includes('initialization error')) {
        throw new Error(
            'mochijsnative: the host executable does not export the MBJS_* engine ABI.\n' +
            '  Rebuild the host with -Wl,--export-all-symbols (plus --whole-archive so\n' +
            '  the engine TUs are not dropped), e.g. scripts/build_manual.sh in the\n' +
            '  mochiberry repo. Underlying error: ' + msg);
    }
    throw err;
}
export const version = nativeHandle.version();
export const engineVersion = nativeHandle.engineVersion();
export const abi = JSON.parse(nativeHandle.abi());
export const symbols = abi.symbols || {};
