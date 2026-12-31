/**
 * Builds the static city search index from GeoNames (CC BY 4.0).
 *
 * The output is a prefix trie of small JSON files in public/c/: the file for a prefix
 * holds every match when there are few, otherwise only the most populous ones. c/index.json
 * lists the prefixes that branch, so the client goes straight to the right file and each
 * keystroke costs at most one tiny, cacheable, Worker-free request.
 *
 * File:  [[name, region, lat, lon, population, aliases?][]
 *        aliases are separated by |
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fold, shardName } from "../src/shared/fold.ts";

const OUT = new URL("../public/c/", import.meta.url).pathname;
const BASE = "https://download.geonames.org/export/dump/";
const LEAF = 220; // most entries in a file that claims to be complete
const HEAD = 30; // entries kept when a prefix has more matches than that
const DEPTH = 5;

if (process.argv.includes("--if-missing") && existsSync(join(OUT, "a.json"))) process.exit(0);

const src = process.env.GEONAMES_DIR ?? mkdtempSync(join(tmpdir(), "geonames-"));
await Promise.all(
  ["cities500.zip", "admin1CodesASCII.txt", "countryInfo.txt"].map(async (f) => {
    if (existsSync(join(src, f))) return;
    const r = await fetch(BASE + f);
    if (!r.ok) throw new Error(`GeoNames ${f}: ${r.status}`);
    writeFileSync(join(src, f), new Uint8Array(await r.arrayBuffer()));
  }),
);
const read = (f: string) => readFileSync(join(src, f), "utf8").split("\n").filter((l) => l && l[0] !== "#");
const admin = new Map(read("admin1CodesASCII.txt").map((l) => l.split("\t") as [string, string]));
const country = new Map(read("countryInfo.txt").map((l) => l.split("\t")).map((c) => [c[0]!, c[4]!]));
const rows = execFileSync("unzip", ["-p", join(src, "cities500.zip")], { maxBuffer: 1 << 28 })
  .toString("utf8")
  .split("\n");

type City = [string, string, number, number, number];
interface Entry { key: string; city: City; as?: string }
const entries: Entry[] = [];

for (const row of rows) {
  const c = row.split("\t");
  if (c.length < 15) continue;
  // Districts, ruins and abandoned places are not cities people look for.
  if (["PPLX", "PPLQ", "PPLH", "PPLW", "PPLCH"].includes(c[7]!)) continue;
  const name = c[1]!;
  const pop = +c[14]!;
  const land = country.get(c[8]!) ?? c[8]!;
  const region = admin.get(`${c[8]}.${c[10]}`);
  const where = region && region !== name && pop < 5e6 ? `${region}, ${land}` : land;
  const city: City = [name, where, +(+c[4]!).toFixed(4), +(+c[5]!).toFixed(4), pop];
  const seen = new Set<string>();
  const add = (label: string, shown: boolean) => {
    const key = fold(label);
    if (!key || seen.has(key)) return;
    // Skip aliases already reachable by typing a name we have.
    for (const s of seen) if (s.startsWith(key)) return;
    seen.add(key);
    entries.push(shown ? { key, city, as: label } : { key, city });
  };
  add(name, false);
  add(c[2]!, true);
  // "Paulo" should find São Paulo, "York" New York.
  if (pop > 100_000) {
    const words = fold(name).split(" ");
    for (let i = 1; i < words.length; i++) if (words[i]!.length > 3) add(words.slice(i).join(" "), false);
  }
  // Other-language and former names for large places: Bombay, München, 東京.
  if (pop > 400_000) {
    for (const alt of c[3]!.split(",")) {
      if (alt.length > 24 || /\d/.test(alt) ) continue;
      add(alt, true);
    }
  }
}
// An alias has to be typed fairly exactly before it outranks places really called that.
const weight = (e: Entry) => e.city[4] * (e.as ? 0.02 : 1);
entries.sort((a, b) => weight(b) - weight(a));

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
let files = 0;
let bytes = 0;
const branches: string[] = [];

function emit(prefix: string, list: Entry[]): void {
  // One row per city, carrying every alias that starts with this prefix.
  const best = new Map<City, Entry>();
  for (const e of list) {
    const had = best.get(e.city);
    if (!had) best.set(e.city, { ...e });
    else if (e.as) had.as = had.as ? `${had.as}|${e.as}` : e.as;
  }
  const unique = [...best.values()];
  const deep = [...prefix].length >= DEPTH;
  const complete = unique.length <= LEAF || deep;
  const kept = complete ? unique.slice(0, LEAF) : unique.slice(0, HEAD);
  const body = JSON.stringify(kept.map((e) => (e.as ? [...e.city, e.as] : e.city)));
  writeFileSync(join(OUT, `${shardName(prefix)}.json`), body);
  files++;
  bytes += body.length;
  if (complete) return;
  branches.push(prefix);
  const next = new Map<string, Entry[]>();
  for (const e of list) {
    const chars = [...e.key];
    const p = chars.slice(0, [...prefix].length + 1).join("");
    if (p.length === prefix.length) continue;
    const bucket = next.get(p);
    if (bucket) bucket.push(e);
    else next.set(p, [e]);
  }
  for (const [p, l] of next) emit(p, l);
}

const roots = new Map<string, Entry[]>();
for (const e of entries) {
  const p = [...e.key][0]!;
  const bucket = roots.get(p);
  if (bucket) bucket.push(e);
  else roots.set(p, [e]);
}
for (const [p, l] of roots) emit(p, l);
// Tells the client how deep to go, so any query costs a single request.
writeFileSync(join(OUT, "index.json"), JSON.stringify(branches.sort().join(",")));
console.log(`${entries.length} names, ${files} files, ${(bytes / 1e6).toFixed(1)} MB`);
if (files > 15_000) throw new Error("Too many files for the Workers static asset limit");
