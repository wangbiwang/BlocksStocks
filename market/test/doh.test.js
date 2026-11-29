"use strict";
/** 同花顺私有 DoH 报文单测（不联网） */

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildDnsQuery, parseDnsResponse } = require("../src/ths/doh");

test("DNS 查询报文：hq.ths123.com 的 A 记录", () => {
  const query = buildDnsQuery("hq.ths123.com", 1);
  // 12 字节头 + 2+2 + 2+3 + 2+3 + 2+3 + 1 + 4
  assert.equal(query.readUInt16BE(0), 0x1234);
  assert.equal(query.readUInt16BE(4), 1);
  assert.equal(query.subarray(12, 15).toString("ascii"), "\u0002hq");
  assert.equal(query.readUInt16BE(query.length - 4), 1);
});

test("DNS 响应解析：从构造报文还原 A 记录", () => {
  // 构造一个最小响应：1 个 A 记录 1.2.3.4
  const query = buildDnsQuery("a.com", 1);
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 6); // ANCOUNT
  const answer = Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04, 1, 2, 3, 4]);
  const response = Buffer.concat([header, query.subarray(12), answer]);
  const parsed = parseDnsResponse(response);
  assert.equal(parsed.rcode, 0);
  assert.deepEqual(parsed.answers, ["1.2.3.4"]);
});

test("DNS 响应解析：NXDOMAIN（rcode=3）", () => {
  const query = buildDnsQuery("a.com", 1);
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(0x8183, 2);
  header.writeUInt16BE(0, 6);
  const parsed = parseDnsResponse(Buffer.concat([header, query.subarray(12)]));
  assert.equal(parsed.rcode, 3);
  assert.equal(parsed.answers.length, 0);
});
