"use strict";
/**
 * 协议层单测：报文构造必须与公开实现的抓包逐字节一致；
 * 解码必须能从文档中的实盘响应还原数据。
 * 运行：node --test market/test
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");

const {
  parseFrameHeader,
  decompressBody,
  getPrice,
  putPrice,
  getDatetime,
  getVolume,
  formatQuoteTime,
} = require("../src/tdx/protocol");
const commands = require("../src/tdx/commands");

const hex = (buf) => buf.toString("hex");

test("响应帧头解析：证券数量响应（pytdx 文档抓包）", () => {
  const frame = Buffer.from("bccb74000c0c186c00004e0402000200e719", "hex");
  const header = parseFrameHeader(frame.subarray(0, 16));
  assert.equal(header.zipsize, 2);
  assert.equal(header.unzipsize, 2);
  const body = frame.subarray(16);
  assert.equal(body.readUInt16LE(0), 6631); // 文档：深市 6631 只
});

test("响应体解压：zlib 帧（setup1 实测报文形态）", () => {
  const payload = Buffer.from("这次响应是压缩的".repeat(10));
  const compressed = zlib.deflateSync(payload);
  const header = { zipsize: compressed.length, unzipsize: payload.length };
  assert.deepEqual(decompressBody(header, compressed), payload);
  const same = { zipsize: payload.length, unzipsize: payload.length };
  assert.deepEqual(decompressBody(same, payload), payload);
});

test("变长价格整数：解码实盘 K 线首条开盘价", () => {
  // 文档 recv: ... 0a00 | 6ec73301 | b28c01 | ...
  const [openDiff, pos] = getPrice(Buffer.from("b28c01", "hex"), 0);
  assert.equal(openDiff, 9010);
  assert.equal(pos, 3);
});

test("变长价格整数：编码/解码往返", () => {
  for (const value of [0, 1, -1, 63, 64, -64, 1000, -1000, 123456, -123456, 2 ** 31 - 1]) {
    const encoded = putPrice(value);
    const [decoded, pos] = getPrice(encoded, 0);
    assert.equal(decoded, value, `往返失败: ${value}`);
    assert.equal(pos, encoded.length);
  }
});

test("K 线日期解码：日线 YYYYMMDD", () => {
  const dt = getDatetime(9, Buffer.from("6ec73301", "hex"), 0);
  assert.deepEqual({ year: dt.year, month: dt.month, day: dt.day }, { year: 2017, month: 6, day: 6 });
  assert.equal(dt.pos, 4);
});

test("K 线日期解码：分钟线压缩日期", () => {
  // 2024-01-02 10:05 -> zipday = (2024-2004)<<11 | 1*100+2 ; tminutes = 10*60+5
  const zipday = ((2024 - 2004) << 11) | (1 * 100 + 2);
  const tminutes = 10 * 60 + 5;
  const buf = Buffer.alloc(4);
  buf.writeUInt16LE(zipday, 0);
  buf.writeUInt16LE(tminutes, 2);
  const dt = getDatetime(8, buf, 0);
  assert.deepEqual({ year: dt.year, month: dt.month, day: dt.day, hour: dt.hour, minute: dt.minute }, {
    year: 2024,
    month: 1,
    day: 2,
    hour: 10,
    minute: 5,
  });
});

test("成交量自定义浮点：0 值与非零值", () => {
  assert.equal(getVolume(Buffer.from("00000000", "hex"), 0)[0], 0);
  const vol = getVolume(Buffer.from("48d00c00", "hex"), 0)[0];
  assert.ok(Number.isFinite(vol) && vol >= 0, `成交量解码异常: ${vol}`);
});

test("请求报文：证券数量（与公开实现逐字节一致）", () => {
  assert.equal(hex(commands.securityCount(0).build()), "0c0c186c0001080008004e04000075c73301");
  assert.equal(hex(commands.securityCount(1).build()), "0c0c186c0001080008004e04010075c73301");
});

test("请求报文：证券列表", () => {
  assert.equal(hex(commands.securityList(0, 0).build()), "0c0118640101060006005004000000000000");
});

test("请求报文：K 线（与 pytdx 文档 send 一致）", () => {
  const expected = "0c01086401011c001c002d0500003030303030310900010000000a0000000000000000000000";
  assert.equal(hex(commands.securityBars(9, 0, "000001", 0, 10).build()), expected);
});

test("请求报文：今日分时", () => {
  assert.equal(hex(commands.minuteTime(0, "000001").build()), "0c1b080001010e000e001d05000030303030303100000000");
});

test("请求报文：逐笔成交", () => {
  const packet = commands.transaction(0, "000001", 0, 10).build();
  // 12 字节头 + <H6sHH>（市场/代码/起始/条数）= 24 字节
  assert.equal(packet.length, 24);
  assert.equal(hex(packet.subarray(0, 12)), "0c17080101010e000e00c50f");
  assert.equal(packet.readUInt16LE(12), 0);
  assert.equal(packet.subarray(14, 20).toString("latin1"), "000001");
  assert.equal(packet.readUInt16LE(20), 0);
  assert.equal(packet.readUInt16LE(22), 10);
});

test("K 线响应解析：文档实盘报文 10 条", () => {
  const recvHex =
    "b1cb74000c01086401002d05aa00aa00" +
    "0a00" +
    "6ec73301b28c011e3254a081ad4816d6984d6fc7330154ae0182024ab0a51d4978090c4e70" +
    "c733015414285e8003bb488b59a64d71c73301140086015ec059274945cb154e74c733010068" +
    "28724060f648ae0edc4d75c73301000a1e7c40f6da48a37dc24d76c7330100680ad0018052b7" +
    "48ad68a24d77c7330100680072a0f0a448f8b9914d78c733010054285ee0a48b48c294764d7b" +
    "c733010aa401b8014a001def4874abd44d";
  const frame = Buffer.from(recvHex, "hex");
  const header = parseFrameHeader(frame.subarray(0, 16));
  const body = decompressBody(header, frame.subarray(16));
  const bars = commands.securityBars(9, 0, "000001", 0, 10).parse(body);
  assert.equal(bars.length, 10);
  assert.equal(bars[0].date, "2017-06-06");
  assert.equal(bars[0].open, 9.010);
  assert.ok(bars[0].close > 0 && bars[0].high >= bars[0].low);
});

test("行情快照时间格式化", () => {
  assert.equal(formatQuoteTime(14999212), "14:59:57.163");
});

test("K 线空包：明确抛 EMPTY_BARS 而不是静默返回空数组", () => {
  assert.throws(() => commands.securityBars(9, 0, "000001", 0, 10).parse(Buffer.from("2003", "hex")), (error) => {
    assert.equal(error.code, "EMPTY_BARS");
    return true;
  });
});
test("今日分时新格式（2026 现网）：显式抛 MINUTE_FORMAT_CHANGED 以便回退", () => {
  // 实测 body 头：count=72 + 3 字节 + ASCII 代码 000001
  const body = Buffer.from("48000000003030303030317c058d1301", "hex");
  assert.throws(() => commands.minuteTime(0, "000001").parse(body), (error) => {
    assert.equal(error.code, "MINUTE_FORMAT_CHANGED");
    return true;
  });
});

test("历史分时：正常解析（skip=6）", () => {
  // 构造 1 个点：count=1 + 4 字节未知 + (价差 1220, unknown 0, 量 100)
  const body = Buffer.alloc(2 + 4 + 5);
  body.writeUInt16LE(1, 0);
  body[6] = 0x84; // 1220 = 0b10011000100：低 6 位 4 | 续位 0x80
  body[7] = 0x13; // 高位 19
  body[8] = 0x00; // unknown
  body[9] = 0xa4; // vol=100：低 6 位 36 | 续位 0x80（注意 bit6 是符号位，0x64 会被解析成 -36）
  body[10] = 0x01; // 高位 1
  const points = commands.historyMinuteTime(0, "000001", 20261124).parse(body);
  assert.equal(points.length, 1);
  assert.equal(points[0].price, 12.2);
  assert.equal(points[0].vol, 100);
});
test("握手包：新版 v6 hello + setup2（2026-11-25 抓包，缺它会退回空包）", () => {
  assert.equal(hex(commands.SETUP_PACKETS[0]), "0c0000000000020002001500");
  assert.equal(hex(commands.SETUP_PACKETS[1]), "0c0218940001030003000d0002");
  assert.equal(commands.SETUP_PACKETS.length, 2);
});
test("除权除息：请求报文结构", () => {
  const pkg = commands.xdxrInfo(0, "000001").build();
  assert.equal(pkg.length, 21);
  assert.equal(hex(pkg.subarray(0, 14)), "0c1f187600010b000b000f000100");
  assert.equal(pkg[14], 0);
  assert.equal(pkg.subarray(15, 21).toString("latin1"), "000001");
});
test("板块文件解析：合成分片", () => {
  const buf = Buffer.alloc(384 + 2 + 2813 + 2813);
  buf.writeUInt16LE(2, 384);
  const writeRec = (off, name, codes) => {
    buf.write(name, off, "latin1");
    buf.writeUInt16LE(codes.length, off + 9);
    buf.writeUInt16LE(0, off + 11);
    codes.forEach((c, i) => buf.write(c, off + 13 + i * 7, "latin1"));
  };
  writeRec(386, "TEST_A", ["000001", "600000"]);
  writeRec(386 + 2813, "TEST_B", ["300750"]);
  const blocks = require("../src/tdx/block").parseBlockDat(buf, "block_gn.dat");
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].name, "TEST_A");
  assert.deepEqual(blocks[0].codes, ["000001", "600000"]);
  assert.equal(blocks[0].categoryLabel, "概念");
  assert.deepEqual(blocks[1].codes, ["300750"]);
});

test("板块文件请求报文：元数据与分片", () => {
  const meta = commands.blockInfoMeta("block_gn.dat").build();
  assert.equal(meta.length, 52);
  assert.equal(hex(meta.subarray(0, 12)), "0c39186900012a002a00c502");
  assert.equal(meta.subarray(12, 24).toString("latin1"), "block_gn.dat");
  const chunk = commands.blockInfo("block_gn.dat", 0, 30000).build();
  assert.equal(chunk.length, 120);
  assert.equal(hex(chunk.subarray(0, 12)), "0c37186a00016e006e00b906");
  assert.equal(chunk.readUInt32LE(12), 0);
  assert.equal(chunk.readUInt32LE(16), 30000);
});
test("行业分类：树解析与成员汇总", () => {
  const tree = require("../src/tdx/taxonomy").parseIndustryTree(Buffer.from("#TDXNHY\nT01|Energy\nT0101|Coal\nT010101|CoalMining\n"));
  assert.equal(tree.size, 3);
  assert.equal(tree.nodes.get("T010101").level, 3);
  assert.equal(tree.nodes.get("T010101").parent, "T0101");
  const stocks = require("../src/tdx/taxonomy").parseStockIndustry(Buffer.from("0|000001|T010101|||X1\n1|600000|T0101|||X2\n"));
  assert.equal(stocks.length, 2);
  const built = require("../src/tdx/taxonomy").buildIndustryBlocks(tree, stocks, { indices: [{ code: "881001", name: "Coal" }] });
  const byName = Object.fromEntries(built.blocks.map((b) => [b.name, b]));
  assert.deepEqual(byName["CoalMining"].members, ["000001"]);
  assert.deepEqual(byName["Coal"].members.sort(), ["000001", "600000"]);
  assert.deepEqual(byName["Energy"].members.sort(), ["000001", "600000"]);
  assert.equal(byName["Coal"].indexCode, "881001");
  assert.equal(built.mappedStocks, 2);
});