import assert from "node:assert/strict";
import { test } from "node:test";
import { Pace } from "../src/app/pace.ts";

/** Final scale after 400 frames, given a frame time that may depend on the scale. */
function settle(interval: (scale: number) => number): number {
  const pace = new Pace();
  let scale = 1;
  for (let i = 0; i < 400; i++) scale = pace.frame(interval(scale)) ?? scale;
  return scale;
}

test("a display that keeps up stays sharp", () => {
  assert.equal(settle(() => 16.7), 1);
  assert.equal(settle(() => 8.3), 1);
});

test("a 30 fps cap does not blur the picture", () => {
  assert.equal(settle(() => 33.3), 1);
});

test("a slow GPU settles at a resolution it can hold", () => {
  assert.equal(settle((s) => Math.max(16.7, 36 * s * s)), 0.64);
  assert.equal(settle((s) => Math.max(16.7, 60 * s * s)), 0.5);
});
