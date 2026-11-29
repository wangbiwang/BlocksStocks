"use strict";
/** 同花顺帧层单测（24 字节头 + 负载 + 8 字节对齐） */

const test = require("node:test");
const assert = require("node:assert/strict");

const { HEADER_SIZE, encodeHeader, parseHeader, buildPacket, parsePacket, FrameReader, ENCRYPT } = require("../src/ths/protocol");

test("头部编解码往返", () => {
  const header = { id: 2201, type: 0x10000001, frameId: 7, pageId: 0, dataLength: 0, textLength: 0 };
  const parsed = parseHeader(encodeHeader(header));
  assert.equal(parsed.headLength, HEADER_SIZE);
  assert.equal(parsed.id, 2201);
  assert.equal(parsed.frameId, 7);
  assert.equal(parsed.encryptType, ENCRYPT.DES);
  assert.equal(parsed.compressed, false);
});

test("组包：头部长度/负载长度/对齐填充", () => {
  const packet = buildPacket({ id: 1, type: 0 }, Buffer.from("aabb", "hex"), "hi");
  assert.equal(packet.length % 8, 0);
  const header = parseHeader(packet);
  assert.equal(header.dataLength, 2);
  assert.equal(header.textLength, 2);
  const frame = parsePacket(packet);
  assert.equal(frame.data.toString("hex"), "aabb");
  assert.equal(frame.text.toString("utf8"), "hi");
});

test("snappy 压缩标志位识别", () => {
  const parsed = parseHeader(encodeHeader({ id: 1, type: 0x1000 }));
  assert.equal(parsed.compressed, true);
});

test("FrameReader：粘包/半包切分", () => {
  const a = buildPacket({ id: 1 }, Buffer.from("01", "hex"));
  const b = buildPacket({ id: 2 }, Buffer.from("0203", "hex"));
  const reader = new FrameReader();
  assert.equal(reader.push(Buffer.concat([a, b.subarray(0, 10)])).length, 1);
  assert.equal(reader.push(b.subarray(10)).length, 1);
});
