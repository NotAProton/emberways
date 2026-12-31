import type { FromWorker, Route, Spot, ToWorker } from "../engine/protocol.ts";
import ComputeWorker from "../engine/compute.worker.ts?worker&inline";
import { centreTiles, latOf, lonOf, metresPerUnit, tileUrl, tileX, tileY } from "../shared/geo.ts";
import { EXTENT } from "../shared/roads.ts";
import { CameraControl } from "./camera.ts";
import { Pace } from "./pace.ts";
import { Renderer, type Dot } from "./renderer.ts";
import { createFinder, type City } from "./search.ts";
import { TileLoader, type TileRef } from "./tiles.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("map");
const label = $<HTMLButtonElement>("city");
const status = $("status");
const actions = $("actions");
const finderEl = $("finder");
const input = $<HTMLInputElement>("q");
const params = new URLSearchParams(location.search);
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const thrifty = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true;

const FAMOUS: City[] = [
  { name: "Chicago", region: "Illinois, United States", lat: 41.8781, lon: -87.6298, pop: 2_700_000 },
  { name: "Rome", region: "Lazio, Italy", lat: 41.8933, lon: 12.4829, pop: 2_300_000 },
  { name: "Tokyo", region: "Japan", lat: 35.6895, lon: 139.6917, pop: 9_700_000 },
  { name: "London", region: "England, United Kingdom", lat: 51.5085, lon: -0.1257, pop: 8_900_000 },
  { name: "Mumbai", region: "Maharashtra, India", lat: 19.0728, lon: 72.8826, pop: 12_600_000 },
];

// Show the words first. Starting WebGL can take a while on a cold GPU process.
await new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done)));

const renderer = new Renderer(canvas);

// --- compute worker -------------------------------------------------------------

const worker = new ComputeWorker();
const send = (m: ToWorker, transfer: Transferable[] = []) => worker.postMessage(m, transfer);
const loader = new TileLoader(send);

// --- state ----------------------------------------------------------------------

/** Tiles sit around the city on a 15 x 15 grid, which keeps coordinates in 16 bits. */
const GRID = 15;
let gen = 0;
let city: City;
let span = 0; // km across a square screen
let origin: [number, number] = [0, 0];
let loaded = new Set<string>();
let ready = false; // the street graph is built
let picks: { x: number; y: number; spot: Spot | null; born: number }[] = [];
let route: Route | null = null;
let burn = -1; // seconds since ignition, or -1
let attract = false; // demo runs behind the search box
let request = 0;
let encoreTimer = 0;
let mapFade = 0;
const pace = new Pace();
const bench = params.has("bench");
if (bench) Object.assign(window, { __renderer: renderer });

// --- layout ---------------------------------------------------------------------

/** How much ground to show, in km across a square of the same area. */
function spanFor(pop: number): number {
  if (pop > 3e6) return 20;
  if (pop > 1e6) return 18;
  if (pop > 3e5) return 14;
  if (pop > 1e5) return 11;
  return pop > 3e4 ? 8 : pop > 0 ? 6 : 14;
}

function layout(): TileRef[] {
  const w = innerWidth;
  const h = innerHeight;
  renderer.resize(w, h, devicePixelRatio || 1);
  const reach = span * Math.max(0.5, Math.min(1.2, Math.sqrt(w * h) / 1440));
  const k = (Math.sqrt(w * h) * metresPerUnit(city.lat)) / (reach * 1000);
  const cx = (tileX(city.lon) - origin[0]) * EXTENT;
  const cy = (tileY(city.lat) - origin[1]) * EXTENT;
  const hw = w / 2 / k;
  const hh = h / 2 / k;
  const x0 = Math.max(0, Math.floor((cx - hw) / EXTENT));
  const x1 = Math.min(GRID - 1, Math.floor((cx + hw) / EXTENT));
  const y0 = Math.max(0, Math.floor((cy - hh) / EXTENT));
  const y1 = Math.min(GRID - 1, Math.floor((cy + hh) / EXTENT));
  camera.fit(cx, cy, k, w, h, [x0 * EXTENT, y0 * EXTENT, (x1 + 1) * EXTENT, (y1 + 1) * EXTENT]);
  renderer.look(camera.now);
  const tiles: TileRef[] = [];
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) tiles.push({ x, y, tx: origin[0] + x, ty: origin[1] + y });
  const far = (t: TileRef) => Math.hypot((t.x + 0.5) * EXTENT - cx, (t.y + 0.5) * EXTENT - cy);
  return tiles.sort((a, b) => far(a) - far(b));
}

// --- opening a city -------------------------------------------------------------

async function open(next: City, wantedSpan = spanFor(next.pop)): Promise<void> {
  gen++;
  loader.cancel();
  stop();
  picks = [];
  ready = false;
  city = next;
  span = wantedSpan;
  origin = [Math.floor(tileX(next.lon)) - (GRID >> 1), Math.floor(tileY(next.lat)) - (GRID >> 1)];
  loaded = new Set();
  renderer.clearRoads();
  mapFade = 0;
  label.textContent = next.name;
  // The demo behind the search box keeps the page's own title, which is what search engines index.
  if (!attract) entitle();
  say("Loading streets");
  await fill();
}

function entitle(): void {
  document.title = `${city.name} · Emberways`;
}

/** Loads whatever tiles the current view needs and does not have. */
async function fill(): Promise<void> {
  const mine = gen;
  const tiles = layout().filter((t) => !loaded.has(`${t.x},${t.y}`));
  send({ t: "reset", gen, tiles: tiles.length });
  wake();
  if (!tiles.length) return;
  for (const t of tiles) loaded.add(`${t.x},${t.y}`);
  const failed = await loader.load(gen, tiles);
  if (mine !== gen) return;
  if (failed === tiles.length) missing();
  else send({ t: "build", gen });
}

function missing(): void {
  say("The streets did not load.", [["Try again", () => void open(city, span)]]);
}

let resizeTimer = 0;
let lastSize = "";
addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    // Mobile browsers resize when the address bar slides; refitting then would jump.
    const size = `${innerWidth}x${Math.round(innerHeight / 120)}`;
    if (size === lastSize) return;
    lastSize = size;
    const before = loaded.size;
    const need = layout().some((t) => !loaded.has(`${t.x},${t.y}`));
    if (need && before) void open(city, span);
    wake();
  }, 150);
});

// --- picking points -------------------------------------------------------------

function tap(px: number, py: number): void {
  if (!finderEl.hidden) {
    closeFinder();
    return;
  }
  if (burn >= 0 && route && burn < route.end) return;
  if (route || picks.length >= 2) clear();
  const [x, y] = camera.toWorld(px, py);
  picks.push({ x, y, spot: null, born: performance.now() });
  prompt();
  wake();
  if (ready) snap(picks.length - 1);
}

function snap(i: number): void {
  const p = picks[i]!;
  send({ t: "pick", gen, id: i, x: p.x, y: p.y });
}

function snapped(i: number, spot: Spot | null): void {
  const p = picks[i];
  if (!p || p.spot || !spot) return;
  if (i === 1 && picks[0]?.spot?.node === spot.node) {
    picks.pop();
    say("That is the same corner. Pick a destination further away.");
    return;
  }
  p.spot = spot;
  p.x = spot.x;
  p.y = spot.y;
  wake();
  if (picks.length === 2 && picks[0]!.spot && picks[1]!.spot) search();
}

function search(): void {
  request++;
  send({ t: "route", gen, id: request, a: picks[0]!.spot!.node, b: picks[1]!.spot!.node, tolerance: 0.4 / camera.now.k });
  if (attract) return;
  const pin = (s: Spot) => `${latOf(origin[1] + s.y / EXTENT).toFixed(5)},${lonOf(origin[0] + s.x / EXTENT).toFixed(5)}`;
  const q = new URLSearchParams({
    at: `${city.lat},${city.lon},${span}`,
    n: city.name,
    a: pin(picks[0]!.spot!),
    b: pin(picks[1]!.spot!),
  });
  if (bench) q.set("bench", "");
  history.replaceState(null, "", `?${q.toString().replaceAll("%2C", ",")}`);
}

function surprise(): void {
  if (!ready) return;
  clear();
  request++;
  // The demo burns beside the search box, not behind it.
  const wide = innerWidth > innerHeight;
  const [x0, y0] = camera.toWorld(attract && wide ? innerWidth * 0.36 : 0, attract && !wide ? innerHeight * 0.45 : 0);
  const [x1, y1] = camera.toWorld(innerWidth, innerHeight);
  send({ t: "random", gen, id: request, box: [x0, y0, x1, y1] });
}

function stop(): void {
  clearTimeout(encoreTimer);
  request++;
  route = null;
  burn = -1;
  renderer.setRoute(null);
}

function clear(): void {
  stop();
  picks = [];
  prompt();
  wake();
}

function ignite(r: Route): void {
  route = r;
  renderer.setRoute(r);
  renderer.look(camera.now);
  // Let the goal marker land first; the driver warms up behind its flare.
  renderer.warm(performance.now());
  burn = -Math.max(0.05, 0.75 - (performance.now() - picks[1]!.born) / 1000);
  if (bench) pace.log = [];
  if (!attract) say("", [["Skip", skip]]);
  wake();
}

function replay(): void {
  if (!route) return;
  clearTimeout(encoreTimer);
  const now = performance.now();
  picks.forEach((p, i) => (p.born = now + i * 350));
  renderer.look(camera.now);
  burn = -1.1;
  if (!attract) say("", [["Skip", skip]]);
  wake();
}

function skip(): void {
  if (route) burn = Math.max(burn, route.end);
}

/** The route has been revealed. */
function finished(): void {
  if (bench) {
    const text = pace.report();
    (window as { __bench?: string }).__bench = text;
    console.info(text);
    pace.log = null;
  }
  if (attract) {
    encoreTimer = window.setTimeout(surprise, 2600);
    return;
  }
  const km = (route!.length * metresPerUnit(city.lat)) / 1000;
  const far = km < 10 ? km.toFixed(1) : Math.round(km).toString();
  say(`${far} km, found after ${route!.count.toLocaleString("en")} blocks`, [
    ["Replay", replay],
    ["New points", clear],
    ["Copy link", share],
  ]);
}

async function share(e: Event): Promise<void> {
  const b = e.currentTarget as HTMLButtonElement;
  try {
    await navigator.clipboard.writeText(location.href);
    b.textContent = "Link copied";
  } catch {
    b.textContent = "Copy it from the address bar";
  }
}

// --- words on screen ------------------------------------------------------------

type Action = [string, (e: Event) => void];

let unsupported = false;

function say(text: string, buttons: Action[] = []): void {
  if (unsupported) {
    text = "This page draws with WebGL2, which this browser has turned off or does not support.";
    buttons = [];
  }
  status.textContent = text;
  actions.replaceChildren(
    ...buttons.map(([name, run]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = name;
      b.addEventListener("click", run);
      return b;
    }),
  );
}

function prompt(): void {
  if (attract) return say("");
  if (picks.length === 0) say("Pick a starting point", ready ? [["Surprise me", surprise]] : []);
  else if (picks.length === 1) say("Now pick a destination", [["Start over", clear]]);
  else say(ready ? "" : "Loading streets");
}

// --- search box -----------------------------------------------------------------

const here = JSON.parse($("here").textContent || "null") as Partial<City> & Pick<City, "name" | "lat" | "lon"> | null;
const near: City | null = here?.name ? { region: "Near you", pop: 0, ...here } : null;

const finder = createFinder({
  input,
  list: $<HTMLUListElement>("results"),
  note: $("note"),
  suggestions: () => [...(near ? [near] : []), ...FAMOUS.filter((c) => c.name !== near?.name)].slice(0, 5),
  choose(c) {
    attract = false;
    finderEl.hidden = true;
    input.blur();
    history.replaceState(null, "", bench ? "?bench" : "/");
    void open(c);
  },
  likely(c) {
    if (thrifty) return;
    for (const [x, y] of centreTiles(c.lat, c.lon)) void fetch(tileUrl(x, y), { priority: "low" }).catch(() => {});
  },
});

function openFinder(): void {
  finderEl.hidden = false;
  input.value = "";
  void finder.update();
  if (matchMedia("(pointer: fine)").matches) input.focus();
}

/** Leaves the search box and hands the current city to the visitor. */
function closeFinder(): void {
  finderEl.hidden = true;
  input.blur();
  if (attract) {
    attract = false;
    entitle();
    clear();
  }
}

label.addEventListener("click", () => {
  if (finderEl.hidden) openFinder();
  else input.focus();
});
$("close").addEventListener("click", closeFinder);
addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!finderEl.hidden) closeFinder();
    else clear();
  } else if (e.key === "/" && finderEl.hidden) {
    e.preventDefault();
    openFinder();
  }
});

// --- frame loop -----------------------------------------------------------------

const camera = new CameraControl(canvas, tap, wake, () => {});
let running = false;
let last = 0;

function wake(): void {
  if (running) return;
  running = true;
  last = 0;
  requestAnimationFrame(frame);
}

/** Marker entrance: swells fast, holds, then shrinks to its settled size. */
function flare(age: number): number {
  if (age < 0) return 0;
  if (age < 0.25) return 1 - (1 - age / 0.25) ** 3;
  if (age < 0.45) return 1;
  return age < 1.05 ? (1 - (age - 0.45) / 0.6) ** 2 : 0;
}

const FLASH = calm ? 0.6 : 0.1;
const HOLD = 0.3;
const FADE = 2;

function frame(now: number): void {
  const ms = last ? now - last : 0;
  last = now;
  // A long gap means the tab was hidden. Resume where we left off.
  const dt = Math.min(ms, 60) / 1000;
  let busy = false;

  if (camera.step(dt || 1 / 60) || renderer.settling || !renderer.ready) busy = true;
  renderer.follow(camera.now);
  if (mapFade < 1 && renderer.ready) {
    mapFade = Math.min(1, mapFade + dt / 0.5);
    busy = true;
  }

  let reveal = 0;
  let ember = 0;
  let fire = -1;
  let dots = 1;
  if (route) {
    const before = burn - route.end;
    burn += dt;
    const past = burn - route.end;
    if (burn >= 0 && past < FLASH) fire = Math.min(burn, route.end + 0.1);
    if (burn > 0 && past < 0) {
      const scale = pace.frame(ms);
      if (scale) renderer.setScale(scale);
    }
    if (past >= 0) {
      const out = (past - FLASH - HOLD) / FADE;
      reveal = past < FLASH ? past / FLASH : Math.max(0, Math.min(1, 1 - out));
      ember = Math.max(0, Math.min(1, out * 1.25));
      dots = Math.max(0, 1 - past / FLASH, ember);
    }
    const total = FLASH + HOLD + FADE;
    if (past < total) busy = true;
    else if (before < total) finished();
  }

  const at = performance.now();
  const marks: Dot[] = [];
  for (const p of picks) {
    const age = (at - p.born) / 1000;
    if (age < 0) {
      busy = true;
      continue;
    }
    if (age < 1.1) busy = true;
    marks.push({ x: p.x, y: p.y, flare: flare(age), alpha: dots });
  }
  renderer.draw(at, { burn: fire, reveal, ember, fade: mapFade, dots: marks });

  if (busy) requestAnimationFrame(frame);
  else running = false;
}

canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());
canvas.addEventListener("webglcontextrestored", () => {
  renderer.setup();
  void open(city, span);
});

// --- worker replies -------------------------------------------------------------

worker.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
  if (m.gen !== gen) return;
  switch (m.t) {
    case "roads":
      renderer.addRoads(m.x, m.y, m.rank, m.seg, performance.now());
      wake();
      break;
    case "direct":
      loader.onDirect(m.ok);
      break;
    case "graph":
      if (m.nodes === null) {
        missing();
        break;
      }
      if (!m.nodes) {
        say("There are no streets here to search. Try another city.");
        break;
      }
      ready = true;
      if (attract && !picks.length) surprise();
      else {
        picks.forEach((_, i) => snap(i));
        prompt();
      }
      break;
    case "pick":
      snapped(m.id, m.spot);
      break;
    case "random":
      if (m.id === request && m.spots) {
        const now = performance.now();
        picks = m.spots.map((s, i) => ({ x: s.x, y: s.y, spot: s, born: now + i * 350 }));
        prompt();
        wake();
        search();
      }
      break;
    case "route":
      if (m.id !== request || picks.length < 2) break;
      if (m.route) ignite(m.route);
      else say("No way through between those points.", [["Start over", clear]]);
  }
};

// --- start ----------------------------------------------------------------------

lastSize = `${innerWidth}x${Math.round(innerHeight / 120)}`;
const at = params.get("at")?.split(",").map(Number);
if (at && at.length >= 2 && at.every(Number.isFinite)) {
  const shared: City = { name: params.get("n")?.slice(0, 60) || "Shared route", region: "", lat: at[0]!, lon: at[1]!, pop: 0 };
  finderEl.hidden = true;
  void open(shared, Math.max(3, Math.min(24, at[2] || 14)));
  for (const key of ["a", "b"]) {
    const p = params.get(key)?.split(",").map(Number);
    if (!p || p.length !== 2 || !p.every(Number.isFinite)) break;
    picks.push({
      x: (tileX(p[1]!) - origin[0]) * EXTENT,
      y: (tileY(p[0]!) - origin[1]) * EXTENT,
      spot: null,
      born: performance.now() + picks.length * 350,
    });
  }
} else {
  attract = !calm && !thrifty;
  openFinder();
  void open(near ?? FAMOUS[0]!);
}

// Last, because it can block for a while: the worker and the tiles are already on their way.
try {
  renderer.start();
} catch (error) {
  unsupported = true;
  worker.terminate();
  say("");
  throw error;
}
