"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { sma, ema, macd, indicators, pct } = require("../lib/indicators");

test("sma 基础", () => {
  assert.deepEqual(sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
});
test("ema 收敛", () => {
  const out = ema([1, 1, 1, 1], 3);
  assert.deepEqual(out.map((x) => Number(x.toFixed(6))), [1, 1, 1, 1]);
});
test("macd 上升序列 dif>0", () => {
  const closes = Array.from({ length: 120 }, (_, i) => 10 + i * 0.1);
  const m = macd(closes);
  assert.ok(m.dif[119] > 0);
  assert.ok(m.hist[119] > 0);
});
test("indicators 输出字段", () => {
  const closes = Array.from({ length: 100 }, (_, i) => 10 + Math.sin(i / 5));
  const r = indicators(closes);
  for (const k of ["close", "ma5", "ma10", "ma21", "ma60", "dif", "dea", "macdHist"]) {
    assert.ok(r[k] !== undefined && r[k] !== null, k);
  }
  assert.equal(r.close, Number(closes[99].toFixed(2)));
});
test("pct 边界", () => {
  assert.equal(pct(11, 10), 10);
  assert.equal(pct(10, 0), null);
});

