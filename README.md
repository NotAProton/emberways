# Emberways

Search a city, pick two points, and watch A* burn through its streets until it finds the shortest way between them.

![Paris at night, with the streets A* has searched glowing yellow](public/og.jpg)

The look comes from [A* Pathfinding Algorithm Visualization on a Real Map](https://www.youtube.com/watch?v=CgW0HPHqFE8), a 2023 video by [ones and zeros](https://www.youtube.com/channel/UCT8dDpDEM80YvcNiZqdbvPg), made with Python, OSMnx and Blender. Emberways recreates that style live in the browser for any city. No footage or code from the video is used.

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
| Page | Worker | Injects the visitor's city and preloads its four centre tiles from the response headers. Script, styles and compute worker are inlined: about 20 KB compressed, one request. |
| Search | Static assets | A prefix trie of small JSON files. One request per query, no Worker involved. |
| Roads | Worker, `Tiles` entrypoint | Reads one z12 OpenFreeMap vector tile and, in WebAssembly, repacks its drivable roads as delta-coded lines, main roads first. Workers Cache keeps the result for 30 days across deploys. |
| Graph | Browser worker | Rebuilds junctions from line geometry in WebAssembly while tiles are still arriving: splits crossings, joins loose ends, keeps bridges separate. |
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

### Changing the WebAssembly

The tile transform and the graph builder are AssemblyScript, in `src/wasm/`. The compiled files are committed so that nothing needs the compiler to build the site. After editing the source, run `pnpm wasm` and commit the result: nothing else will notice that they are out of date.

They are WebAssembly because each runs once, cold, where JavaScript has not been optimised yet. A* itself was no faster that way, so it stayed in TypeScript.

### Changing the tile format

Bump the version in `TILE_PATH` (`src/shared/geo.ts`). Cached tiles outlive deploys, so the URL has to change.

### Pages for search engines

The site's address lives in `src/shared/places.ts` and, for the deployment, in `cloudflare.config.ts`. The same file lists the cities that get a page at `/in/<name>`; the build writes them into the sitemap and the about page. `test/places.test.ts` checks the list.

## Limits

Emberways measures distance only. It ignores one-way streets, turn restrictions, speed limits and traffic, and the tiles leave out some very small lanes. Do not navigate with it.

## Similar projects

- [Map Pathfinding Visualizer](https://github.com/honzaap/Pathfinding) compares four algorithms on real maps.
- [city-roads](https://github.com/anvaka/city-roads) draws every road in a city.
- [ROUTS](https://routs.dev/) races algorithms and simulates traffic.

## Licence

The code is in the public domain under the [Unlicense](UNLICENSE). That does not cover the parts that belong to others:

- Roads © OpenStreetMap contributors (ODbL), via OpenFreeMap and OpenMapTiles
- City names from GeoNames (CC BY 4.0)
- Roboto Condensed (`public/rc.woff2`), under the [SIL Open Font License](public/rc.LICENSE.txt)
