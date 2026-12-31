import { fold, shardName } from "../shared/fold.ts";

export interface City {
  name: string;
  region: string;
  lat: number;
  lon: number;
  pop: number;
}
type Row = [string, string, number, number, number, string?];

const pending = new Map<string, Promise<Row[]>>();
const held = new Map<string, Row[]>();
let branches: Promise<Set<string>> | undefined;

/** Prefixes with too many matches for one file; everything below them has its own. */
function tree(): Promise<Set<string>> {
  branches ??= fetch("/c/index.json")
    .then((r) => r.json())
    .then((s: string) => new Set(s.split(",")));
  branches.catch(() => (branches = undefined));
  return branches;
}

function shard(prefix: string): Promise<Row[]> {
  let p = pending.get(prefix);
  if (!p) {
    p = fetch(`/c/${shardName(prefix)}.json`)
      .then((r) => {
        if (r.ok) return r.json() as Promise<Row[]>;
        if (r.status === 404) return [];
        throw new Error(String(r.status));
      })
      .then((rows) => (held.set(prefix, rows), rows));
    // Let a failed request be retried on the next keystroke.
    p.catch(() => pending.delete(prefix));
    pending.set(prefix, p);
  }
  return p;
}

/**
 * Finds cities with a single request. While it is in flight, `early` receives whatever
 * the files already in memory can answer.
 */
export async function findCities(query: string, early: (c: City[]) => void, limit = 7): Promise<City[]> {
  const q = fold(query);
  const chars = [...q];
  for (let n = chars.length; n > 0; n--) {
    const rows = held.get(chars.slice(0, n).join(""));
    if (!rows) continue;
    const found = pick(rows, q, limit);
    if (found.length) early(found);
    break;
  }
  const deep = await tree();
  let n = 1;
  while (n < chars.length && deep.has(chars.slice(0, n).join(""))) n++;
  return pick(await shard(chars.slice(0, n).join("")), q, limit);
}

function pick(rows: Row[], q: string, limit: number): City[] {
  const exact: City[] = [];
  const rest: City[] = [];
  for (const [name, region, lat, lon, pop, alias] of rows) {
    const key = fold(name);
    const also = alias ? alias.split("|").map(fold) : [];
    // The region is part of the haystack so "paris texas" works.
    const full = `${key} ${fold(region)}`;
    if (!full.startsWith(q) && !` ${key}`.includes(` ${q}`) && !also.some((a) => a.startsWith(q))) continue;
    (key === q || also.includes(q) ? exact : rest).push({ name, region, lat, lon, pop });
    if (exact.length + rest.length >= 60) break;
  }
  return [...exact, ...rest].slice(0, limit);
}

export interface FinderOptions {
  input: HTMLInputElement;
  list: HTMLUListElement;
  note: HTMLElement;
  /** Shown while the field is empty. */
  suggestions: () => City[];
  choose: (city: City) => void;
  /** Called with the most likely choice so its map can start downloading. */
  likely: (city: City) => void;
}

/** ARIA combobox over the static city index. */
export function createFinder({ input, list, note, suggestions, choose, likely }: FinderOptions) {
  let shown: City[] = [];
  let active = -1;
  let turn = 0;
  let timer = 0;

  const mark = (i: number) => {
    active = i;
    [...list.children].forEach((el, j) => el.setAttribute("aria-selected", String(j === i)));
    if (i >= 0) input.setAttribute("aria-activedescendant", `city-${i}`);
    else input.removeAttribute("aria-activedescendant");
  };
  const show = (cities: City[]) => {
    shown = cities;
    list.replaceChildren(
      ...cities.map((c, i) => {
        const li = document.createElement("li");
        li.id = `city-${i}`;
        li.role = "option";
        const name = document.createElement("b");
        name.textContent = c.name;
        const region = document.createElement("span");
        region.textContent = c.region;
        li.append(name, region);
        return li;
      }),
    );
    input.setAttribute("aria-expanded", String(cities.length > 0));
    mark(input.value.trim() && cities.length ? 0 : -1);
  };
  const update = async () => {
    const mine = ++turn;
    clearTimeout(timer);
    if (!fold(input.value)) {
      note.textContent = "";
      show(suggestions());
      return;
    }
    try {
      const cities = await findCities(input.value, (c) => mine === turn && show(c));
      if (mine !== turn) return;
      note.textContent = cities.length ? "" : "No city by that name. Try a nearby one.";
      show(cities);
      if (cities[0]) timer = window.setTimeout(() => likely(cities[0]!), 180);
    } catch {
      if (mine === turn) note.textContent = "Search needs a connection. Check yours and type again.";
    }
  };

  input.addEventListener("focus", () => void tree().catch(() => {}), { once: true });
  input.addEventListener("input", () => void update());
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length) mark((active + (e.key === "ArrowDown" ? 1 : shown.length) + (active < 0 && e.key === "ArrowUp" ? 1 : 0) - (e.key === "ArrowUp" ? 1 : 0)) % shown.length);
    } else if (e.key === "Enter" && !e.isComposing) {
      const c = shown[Math.max(0, active)];
      if (c) choose(c);
    }
  });
  list.addEventListener("pointermove", (e) => {
    const i = [...list.children].indexOf((e.target as Element).closest("li")!);
    if (i >= 0 && i !== active) mark(i);
  });
  // Keep focus in the field so a tap does not flash the keyboard.
  list.addEventListener("pointerdown", (e) => e.preventDefault());
  list.addEventListener("click", (e) => {
    const i = [...list.children].indexOf((e.target as Element).closest("li")!);
    if (shown[i]) choose(shown[i]);
  });
  return { update };
}
