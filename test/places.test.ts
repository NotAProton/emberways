import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ORIGIN, PLACES, placeBySlug } from "../src/shared/places.ts";

test("city pages have unique, well-formed addresses and real coordinates", () => {
  assert.equal(placeBySlug.size, PLACES.length);
  for (const p of PLACES) {
    assert.match(p.slug, /^[a-z]+(-[a-z]+)*$/);
    assert.ok(Math.abs(p.lat) < 85 && Math.abs(p.lon) <= 180 && p.pop > 0, p.name);
  }
});

test("the deployment uses the same address as the canonical links", () => {
  const config = readFileSync(new URL("../cloudflare.config.ts", import.meta.url), "utf8");
  assert.ok(config.includes(`domains: ["${new URL(ORIGIN).host}"]`));
});
