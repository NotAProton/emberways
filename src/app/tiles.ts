import type { ToWorker } from "../engine/protocol.ts";
import { tileUrl } from "../shared/geo.ts";

export interface TileRef {
  /** Absolute z12 tile. */
  tx: number;
  ty: number;
  /** Position relative to the world origin. */
  x: number;
  y: number;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Streams tiles into the compute worker chunk by chunk, so main roads show up while
 * side streets are still downloading. Resolves with the number of tiles that failed.
 */
export class TileLoader {
  private abort = new AbortController();
  private direct: ((ok: boolean) => void)[] = [];
  private readonly send: (m: ToWorker, transfer?: Transferable[]) => void;

  constructor(send: (m: ToWorker, transfer?: Transferable[]) => void) {
    this.send = send;
  }

  cancel(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.direct = [];
  }

  onDirect(ok: boolean): void {
    this.direct.shift()?.(ok);
  }

  async load(gen: number, tiles: TileRef[]): Promise<number> {
    const { signal } = this.abort;
    const results = await Promise.all(tiles.map((t, i) => this.one(gen, t, i, signal)));
    return results.filter((ok) => !ok).length;
  }

  private async one(gen: number, t: TileRef, index: number, signal: AbortSignal): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let sent = false;
      try {
        const res = await fetch(tileUrl(t.tx, t.ty), { signal, priority: index < 4 ? "high" : "auto" });
        if (!res.ok || !res.body) throw new Error(String(res.status));
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return true;
          sent = true;
          const bytes = value.byteLength === value.buffer.byteLength ? value : value.slice();
          this.send({ t: "chunk", gen, x: t.x, y: t.y, bytes }, [bytes.buffer]);
        }
      } catch {
        if (signal.aborted) return false;
        // A stream cut off midway already delivered its main roads; keep those.
        if (sent) return false;
        await wait(250 * 2 ** attempt);
        if (signal.aborted) return false;
      }
    }
    // Our edge is unreachable or over its limits: build this tile in the browser.
    return new Promise((resolve) => {
      this.direct.push(resolve);
      signal.addEventListener("abort", () => resolve(false), { once: true });
      this.send({ t: "direct", gen, x: t.x, y: t.y, tx: t.tx, ty: t.ty });
    });
  }
}
