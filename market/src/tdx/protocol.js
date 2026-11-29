"use strict";
/**
 * 通达信(TDX) 私有二进制协议：常量、帧头、数值编解码。
 *
 * 该协议没有官方文档，以下实现依据公开实现（pytdx / xmtdx）与本地实测报文交叉验证：
 * - 响应帧 = 16 字节头 `<IIIHH` + body；[12:14]=zipsize，[14:16]=unzipsize，
 *   两者不等时 body 为 zlib 压缩数据。
 * - 价格/增量整数为“变长有符号”编码（低 6 位起始，bit6 为符号，bit7 为续位）。
 * - 成交量/股本为 TDX 自定义 4 字节浮点。
 * 六个属性的原始报文样例见 test/protocol.test.js。
 */

const zlib = require("node:zlib");

/** 市场代码 */
const MARKET = Object.freeze({ SZ: 0, SH: 1, BJ: 2 });
const MARKET_NAME = Object.freeze({ 0: "SZ", 1: "SH", 2: "BJ" });

/** K 线周期（security_bars 的 category 字段） */
const KLINE = Object.freeze({
  MIN_5: 0,
  MIN_15: 1,
  MIN_30: 2,
  HOUR_1: 3,
  DAY: 4,
  WEEK: 5,
  MONTH: 6,
  MIN_1_EX: 7,
  MIN_1: 8,
  DAY_ALT: 9,
  SEASON: 10,
  YEAR: 11,
});
const KLINE_NAME = Object.freeze(
  Object.fromEntries(Object.entries(KLINE).map(([name, value]) => [value, name]))
);

/** 单次请求上限 */
const LIMITS = Object.freeze({ KLINE_COUNT: 800, MINUTE_POINTS: 240, QUOTE_BATCH: 80, LIST_PAGE: 1000 });

const RESPONSE_HEADER_SIZE = 16;

class ProtocolError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    Object.assign(this, extra);
  }
}

/** 解析 16 字节响应帧头 */
function parseFrameHeader(buf) {
  if (buf.length < RESPONSE_HEADER_SIZE) {
    throw new ProtocolError("BAD_FRAME", `响应帧头长度不足: ${buf.length}`);
  }
  return {
    unknown0: buf.readUInt32LE(0),
    unknown1: buf.readUInt32LE(4),
    unknown2: buf.readUInt32LE(8),
    zipsize: buf.readUInt16LE(12),
    unzipsize: buf.readUInt16LE(14),
  };
}

/** 按帧头解压 body */
function decompressBody(header, rawBody) {
  if (rawBody.length !== header.zipsize) {
    throw new ProtocolError("BAD_FRAME", `响应 body 长度不符: 期望 ${header.zipsize}，实际 ${rawBody.length}`);
  }
  let body = rawBody;
  if (header.zipsize !== header.unzipsize) {
    try {
      body = zlib.inflateSync(rawBody);
    } catch (error) {
      throw new ProtocolError("BAD_ZLIB", `响应 body 解压失败: ${error.message}`, { cause: error });
    }
    if (body.length !== header.unzipsize) {
      throw new ProtocolError("BAD_FRAME", `解压长度不符: 期望 ${header.unzipsize}，实际 ${body.length}`);
    }
  }
  return body;
}

/**
 * 解码 TDX 变长有符号整数（价格差分、量差分、五档档位量等通用）。
 * @returns {[number, number]} [value, nextPos]
 */
function getPrice(buf, pos) {
  if (pos >= buf.length) throw new ProtocolError("BAD_BODY", `getPrice 越界: pos=${pos}, len=${buf.length}`);
  let cursor = pos;
  const first = buf[cursor];
  let value = first & 0x3f;
  const negative = (first & 0x40) !== 0;
  let shift = 6;
  if (first & 0x80) {
    for (;;) {
      cursor += 1;
      if (cursor >= buf.length) throw new ProtocolError("BAD_BODY", `getPrice 变长整数截断: pos=${pos}`);
      const byte = buf[cursor];
      value |= (byte & 0x7f) << shift;
      shift += 7;
      if ((byte & 0x80) === 0) break;
    }
  }
  cursor += 1;
  return [negative ? -value : value, cursor];
}

/** 编码 TDX 变长有符号整数（构造请求包时使用） */
function putPrice(value) {
  const negative = value < 0;
  let rest = Math.abs(value);
  let first = rest & 0x3f;
  rest = Math.floor(rest / 64);
  if (negative) first |= 0x40;
  if (rest > 0) first |= 0x80;
  const bytes = [first];
  while (rest > 0) {
    let byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    bytes.push(byte);
  }
  return Buffer.from(bytes);
}

/** 解码 TDX 自定义 4 字节浮点（成交量/股本/前收） */
function getVolume(buf, pos) {
  if (pos + 4 > buf.length) throw new ProtocolError("BAD_BODY", `getVolume 越界: pos=${pos}`);
  return [decodeVolumeRaw(buf.readUInt32LE(pos)), pos + 4];
}

function pow2(exp) {
  return exp >= 0 ? 2 ** exp : 1 / 2 ** -exp;
}

function decodeVolumeRaw(ivol) {
  if (ivol === 0) return 0;
  const logpoint = (ivol >>> 24) & 0xff;
  const hleax = (ivol >>> 16) & 0xff;
  const lheax = (ivol >>> 8) & 0xff;
  const lleax = ivol & 0xff;
  const exp = logpoint * 2 - 0x7f;
  const base = pow2(exp);
  const expH = logpoint * 2 - 0x86;
  const hi = hleax > 0x80 ? pow2(expH) * 128 + (hleax & 0x7f) * pow2(expH + 1) : pow2(expH) * hleax;
  let mid = pow2(logpoint * 2 - 0x8e) * lheax;
  let low = pow2(logpoint * 2 - 0x96) * lleax;
  if (hleax & 0x80) {
    mid *= 2;
    low *= 2;
  }
  return base + hi + mid + low;
}

/**
 * 解码 K 线时间戳。
 * category < 4 或 == 7/8 为“压缩日期 + 分钟数”，其余为 YYYYMMDD 整数。
 * @returns {{year:number,month:number,day:number,hour:number,minute:number,pos:number}}
 */
function getDatetime(category, buf, pos) {
  if (category < 4 || category === 7 || category === 8) {
    if (pos + 4 > buf.length) throw new ProtocolError("BAD_BODY", `K线时间越界: pos=${pos}`);
    const zipday = buf.readUInt16LE(pos);
    const tminutes = buf.readUInt16LE(pos + 2);
    return {
      year: (zipday >> 11) + 2004,
      month: Math.floor((zipday % 2048) / 100),
      day: (zipday % 2048) % 100,
      hour: Math.floor(tminutes / 60),
      minute: tminutes % 60,
      pos: pos + 4,
    };
  }
  if (pos + 4 > buf.length) throw new ProtocolError("BAD_BODY", `K线日期越界: pos=${pos}`);
  const zipday = buf.readUInt32LE(pos);
  return {
    year: Math.floor(zipday / 10000),
    month: Math.floor((zipday % 10000) / 100),
    day: zipday % 100,
    hour: 15,
    minute: 0,
    pos: pos + 4,
  };
}

/** 解码 2 字节分钟数时间（逐笔成交用） */
function getTime(buf, pos) {
  if (pos + 2 > buf.length) throw new ProtocolError("BAD_BODY", `时间越界: pos=${pos}`);
  const tminutes = buf.readUInt16LE(pos);
  return { hour: Math.floor(tminutes / 60), minute: tminutes % 60, pos: pos + 2 };
}

/** 行情快照时间：小时 + 百万分之一小时 */
function formatQuoteTime(raw) {
  const hours = Math.floor(raw / 1_000_000);
  const fractionalHour = raw % 1_000_000;
  const totalMillis = Math.floor((fractionalHour * 3600) / 1000);
  const minutes = Math.floor(totalMillis / 60000);
  const remainder = totalMillis % 60000;
  const seconds = Math.floor(remainder / 1000);
  const millis = remainder % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

/** GBK 解码（证券名称），环境不支持 gbk 时退化为 latin1 */
let gbkDecoder = null;
function decodeGbk(bytes) {
  if (gbkDecoder === null) {
    try {
      gbkDecoder = new TextDecoder("gbk", { fatal: false });
    } catch {
      gbkDecoder = false;
    }
  }
  if (gbkDecoder) return gbkDecoder.decode(bytes);
  return bytes.toString("latin1");
}

const hex = (buf) => Buffer.from(buf).toString("hex");

module.exports = {
  MARKET,
  MARKET_NAME,
  KLINE,
  KLINE_NAME,
  LIMITS,
  RESPONSE_HEADER_SIZE,
  ProtocolError,
  parseFrameHeader,
  decompressBody,
  getPrice,
  putPrice,
  getVolume,
  decodeVolumeRaw,
  getDatetime,
  getTime,
  formatQuoteTime,
  decodeGbk,
  hex,
};
