# Emberways

Search a city, pick two points, and watch A* burn through its streets until it finds the shortest way between them.

```sh
pnpm install
pnpm dev        # http://localhost:5173
pnpm test
pnpm typecheck
pnpm run deploy # builds and publishes to Cloudflare Workers
```

The first `dev` or `build` downloads GeoNames and generates the search index in `public/c/` (needs `unzip`). Run `pnpm cities` to refresh it, then restart `pnpm dev`.

## How it works

| Step | Where | What |
|---|---|---|
| Page | Worker | Injects the visitor's city and preloads its four centre tiles from the response headers. Script, styles and compute worker are inlined: about 21 KB compressed, one request. |
| Search | Static assets | A prefix trie of small JSON files. One request per query, no Worker involved. |
| Roads | Worker, `Tiles` entrypoint | Reads one z12 OpenFreeMap vector tile and repacks its drivable roads as delta-coded lines, main roads first. Workers Cache keeps the result for 30 days across deploys. |
| Graph | Browser worker | Rebuilds junctions from line geometry: splits crossings, joins loose ends, keeps bridges separate. |
| Search run | Browser worker | A* on street length, then a timeline of when each street ignites. |
| Drawing | WebGL2 | See below. |

If the tile endpoint fails, the browser reads OpenFreeMap directly and builds the tile itself.

### Why it stays smooth

- A burn is one instance buffer sorted by ignition time. Each frame uploads a few uniforms; the shader works out how far each flame has run and how hot it is.
- Streets that finished cooling are drawn once into a texture. Only the moving rim is redrawn.
- The unexplored map is also a texture, redrawn only when the camera moves.
- Nothing is drawn when nothing changes.
- If the GPU still cannot keep up, resolution drops a step, and returns if that did not help.

Add `?bench` to the address to log frame times after each burn.

### Changing the tile format

Bump the version in `TILE_PATH` (`src/shared/geo.ts`). Cached tiles outlive deploys, so the URL has to change.

## Data

Roads © OpenStreetMap contributors, via OpenFreeMap and OpenMapTiles. City names from GeoNames (CC BY 4.0). Roboto Condensed under the SIL Open Font License.
