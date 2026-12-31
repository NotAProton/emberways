import { WorkerEntrypoint } from "cloudflare:workers";
import { TILE_PATH, centreTiles, tileUrl } from "../shared/geo.ts";
import { roadsFromMvt } from "../shared/mvt.ts";
import { ZOOM } from "../shared/roads.ts";

const TILEJSON = "https://tiles.openfreemap.org/planet";
const CHICAGO = { name: "Chicago", lat: 41.8781, lon: -87.6298 };

let template: { url: string; until: number } | undefined;

/** OpenFreeMap publishes each weekly build under a dated path; the TileJSON names it. */
async function tileTemplate(): Promise<string> {
  if (template && template.until > Date.now()) return template.url;
  const res = await fetch(TILEJSON, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!res.ok) throw new Error(`TileJSON ${res.status}`);
  const { tiles } = await res.json<{ tiles: string[] }>();
  template = { url: tiles[0]!, until: Date.now() + 3_600_000 };
  return template.url;
}

/** Road tiles. Workers Cache sits in front, so each tile is computed about once a month. */
export class Tiles extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const m = /^\/r\/\d+\/(\d{1,4})\/(\d{1,4})$/.exec(new URL(request.url).pathname);
    const x = Number(m?.[1]);
    const y = Number(m?.[2]);
    if (!m || x >= 2 ** ZOOM || y >= 2 ** ZOOM) return new Response("Not found", { status: 404 });
    try {
      const url = (await tileTemplate())
        .replace("{z}", String(ZOOM))
        .replace("{x}", String(x))
        .replace("{y}", String(y));
      const res = await fetch(url, { cf: { cacheTtl: 604_800, cacheEverything: true } });
      // Open ocean has no tile. That is an empty map, not an error.
      if (!res.ok && res.status !== 404 && res.status !== 204) throw new Error(`Tile ${res.status}`);
      const mvt = res.ok ? new Uint8Array(await res.arrayBuffer()) : new Uint8Array(0);
      return new Response(roadsFromMvt(mvt), {
        headers: {
          // One of the few binary types Cloudflare compresses on the way out.
          "content-type": "application/x-protobuf",
          "cache-control": "public, max-age=2592000, stale-while-revalidate=2592000",
          "x-content-type-options": "nosniff",
        },
      });
    } catch (error) {
      console.error(error);
      return new Response("Upstream tile unavailable", {
        status: 502,
        headers: { "cache-control": "no-store" },
      });
    }
  }
}

/** Where to open the map: a shared link's city, else the visitor's, else Chicago. */
function place(request: Request, url: URL) {
  const at = url.searchParams.get("at")?.split(",").map(Number);
  if (at && at.length >= 2 && Number.isFinite(at[0]) && Number.isFinite(at[1])) {
    return { lat: at[0]!, lon: at[1]!, name: "" };
  }
  const cf = request.cf;
  const lat = Number(cf?.latitude);
  const lon = Number(cf?.longitude);
  if (typeof cf?.city === "string" && cf.city && Number.isFinite(lat) && Number.isFinite(lon)) {
    return { name: cf.city, lat, lon };
  }
  return CHICAGO;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith(TILE_PATH)) return ctx.exports.Tiles.fetch(request);
    if (url.pathname !== "/") return new Response("Not found", { status: 404 });

    const page = await env.ASSETS.fetch(request);
    if (page.status !== 200) return page;
    const here = place(request, url);
    const headers = new Headers(page.headers);
    headers.set("cache-control", "private, no-cache");
    headers.delete("etag");
    // Tile downloads start from the response headers, before any HTML is parsed.
    headers.append(
      "link",
      centreTiles(here.lat, here.lon)
        .map(([x, y]) => `<${tileUrl(x, y)}>; rel=preload; as=fetch; crossorigin`)
        .join(", "),
    );
    return new HTMLRewriter()
      .on("#here", {
        element(el) {
          el.setInnerContent(JSON.stringify(here).replace(/</g, "\\u003c"), { html: true });
        },
      })
      .transform(new Response(page.body, { status: 200, headers }));
  },
} satisfies ExportedHandler<Env>;
