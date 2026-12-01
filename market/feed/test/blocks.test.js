"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { inferMarket, isA } = require("../lib/blocks");

test("市场推断", () => {
  assert.equal(inferMarket("600519"), 1);
  assert.equal(inferMarket("000001"), 0);
  assert.equal(inferMarket("300750"), 0);
  assert.equal(inferMarket("830799"), 2);
});
test("A 股过滤（主板/创业）", () => {
  assert.equal(isA("600519"), true);
  assert.equal(isA("300750"), true);
  assert.equal(isA("688981"), false);
  assert.equal(isA("830799"), false);
});

