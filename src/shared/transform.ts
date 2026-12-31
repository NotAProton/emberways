/**
 * Loads tile.wasm, which turns an OpenMapTiles vector tile into a road tile. Built from
 * src/wasm/tile.ts; the edge runs it for every tile, the browser only when the edge fails.
 */
interface Exports {
  memory: WebAssembly.Memory;
  input(bytes: number): number;
  transform(): number;
  output(): number;
}

export function loadTransform(module: WebAssembly.Module): (mvt: Uint8Array) => Uint8Array<ArrayBuffer> {
  const wasm = new WebAssembly.Instance(module, {}).exports as unknown as Exports;
  return (mvt) => {
    const at = wasm.input(mvt.length);
    new Uint8Array(wasm.memory.buffer).set(mvt, at);
    const length = wasm.transform();
    return new Uint8Array(wasm.memory.buffer).slice(wasm.output(), wasm.output() + length);
  };
}
