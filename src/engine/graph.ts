/**
 * The street graph, built by graph.wasm. The work itself is in src/wasm/graph.ts.
 */
import type { Lines } from "../shared/roads.ts";

export interface Graph {
  nodes: number;
  x: Float32Array;
  y: Float32Array;
  /** CSR adjacency: edges of node n are first[n]..first[n + 1]. */
  first: Uint32Array;
  to: Uint32Array;
  cost: Float32Array;
  /** Undirected edge id for each half edge. */
  edge: Uint32Array;
  edges: number;
  rank: Uint8Array;
  /** 1 for nodes in the largest connected component. */
  main: Uint8Array;
}

type Address = () => number;
interface Exports {
  memory: WebAssembly.Memory;
  open(tiles: number): void;
  reset(): void;
  add(tx: number, ty: number, rank: number, lines: number): void;
  finish(): number;
  edgeCount(): number;
  xyAt: Address;
  startAt: Address;
  raisedAt: Address;
  xs: Address;
  ys: Address;
  firsts: Address;
  tos: Address;
  costs: Address;
  edgeIds: Address;
  edgeRanks: Address;
  mains: Address;
}

const MAX_POINTS = 1 << 17; // room for one add(), see lineXy in src/wasm/graph.ts

export class GraphBuilder {
  /** Tiles this builder has room for. */
  readonly tiles: number;
  private readonly wasm: Exports;

  constructor(module: WebAssembly.Module, tiles: number) {
    this.tiles = tiles;
    this.wasm = new WebAssembly.Instance(module, {}).exports as unknown as Exports;
    this.wasm.open(tiles);
  }

  /** Starts over. Graphs built before are overwritten. */
  reset(): void {
    this.wasm.reset();
  }

  /** Adds lines from the tile at world position (tx, ty). */
  add(tx: number, ty: number, { rank, xy, start, elevated }: Lines): void {
    if (xy.length > MAX_POINTS * 2) return;
    const { wasm } = this;
    const { buffer } = wasm.memory;
    new Uint16Array(buffer, wasm.xyAt()).set(xy);
    new Uint32Array(buffer, wasm.startAt()).set(start);
    new Uint8Array(buffer, wasm.raisedAt()).set(elevated);
    wasm.add(tx, ty, rank, elevated.length);
  }

  /** Completes the graph, or returns null without any streets. Valid until reset(). */
  finish(): Graph | null {
    const { wasm } = this;
    const nodes = wasm.finish();
    if (!nodes) return null;
    const edges = wasm.edgeCount();
    const { buffer } = wasm.memory;
    return {
      nodes,
      edges,
      x: new Float32Array(buffer, wasm.xs(), nodes),
      y: new Float32Array(buffer, wasm.ys(), nodes),
      first: new Uint32Array(buffer, wasm.firsts(), nodes + 1),
      to: new Uint32Array(buffer, wasm.tos(), edges * 2),
      cost: new Float32Array(buffer, wasm.costs(), edges * 2),
      edge: new Uint32Array(buffer, wasm.edgeIds(), edges * 2),
      rank: new Uint8Array(buffer, wasm.edgeRanks(), edges),
      main: new Uint8Array(buffer, wasm.mains(), nodes),
    };
  }
}
