import assert from "node:assert/strict";
import { test } from "node:test";
import { fold, shardName } from "../src/shared/fold.ts";

test("search keys ignore case, accents and punctuation", () => {
  assert.equal(fold("São Paulo"), "sao paulo");
  assert.equal(fold("Saint-Denis"), "saint denis");
  assert.equal(fold("Bao'an"), "baoan");
  assert.equal(fold("  Łódź "), "lodz");
  assert.equal(fold("東京"), "東京");
});

test("shard names are safe in a path", () => {
  assert.equal(shardName("sao p"), "sao-20-p");
  assert.equal(shardName("東"), "-6771-");
});
