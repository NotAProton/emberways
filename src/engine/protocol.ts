/** Messages between the page and the compute worker. Coordinates are world units. */
export type ToWorker =
  /** A new city, seen through this many tiles. */
  | { t: "reset"; gen: number; tiles: number }
  | { t: "chunk"; gen: number; x: number; y: number; bytes: Uint8Array<ArrayBuffer> }
  /** Fetch a tile straight from the source when our edge could not provide it. */
  | { t: "direct"; gen: number; x: number; y: number; tx: number; ty: number }
  | { t: "build"; gen: number }
  | { t: "pick"; gen: number; id: number; x: number; y: number }
  | { t: "random"; gen: number; id: number; box: [number, number, number, number] }
  | { t: "route"; gen: number; id: number; a: number; b: number; tolerance: number };

export interface Spot {
  node: number;
  x: number;
  y: number;
}

export interface Route {
  /** GPU instances; see engine/timeline.ts for the layout. */
  data: Uint16Array<ArrayBuffer>;
  count: number;
  t0: Float32Array<ArrayBuffer>;
  span: number;
  end: number;
  /** x, y pairs from start to goal, and a version thinned for the wide glow. */
  path: Float32Array<ArrayBuffer>;
  thin: Float32Array<ArrayBuffer>;
  /** World units. */
  length: number;
}

export type FromWorker =
  | { t: "roads"; gen: number; x: number; y: number; rank: number; seg: Uint16Array<ArrayBuffer> }
  | { t: "direct"; gen: number; ok: boolean }
  /** nodes is null when the graph could not be built. */
  | { t: "graph"; gen: number; nodes: number | null }
  | { t: "pick"; gen: number; id: number; spot: Spot | null }
  | { t: "random"; gen: number; id: number; spots: [Spot, Spot] | null }
  | { t: "route"; gen: number; id: number; route: Route | null };
