"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { limitPctOf, priceLimit, consecutiveLimitUps, minuteIndexToTime } = require("../lib/indicators");

test("涨跌停幅度", () => {
  assert.equal(limitPctOf("600519"), 10);
  assert.equal(limitPctOf("300750"), 20);
  assert.equal(limitPctOf("688981"), 20);
});
test("涨停价", () => {
  assert.equal(priceLimit(10, 10), 11);
  assert.equal(priceLimit(12.34, 10), 13.57);
});
test("连板计数", () => {
  assert.equal(consecutiveLimitUps([10, 11, 12.1, 13.31], 10), 3);
  assert.equal(consecutiveLimitUps([10, 11, 12.0], 10), 0);
  assert.equal(consecutiveLimitUps([10, 10.5], 10), 0);
});
test("分钟索引转时间", () => {
  assert.equal(minuteIndexToTime(0), "09:31");
  assert.equal(minuteIndexToTime(4), "09:35");
  assert.equal(minuteIndexToTime(119), "11:30");
  assert.equal(minuteIndexToTime(120), "13:01");
  assert.equal(minuteIndexToTime(239), "15:00");
});
