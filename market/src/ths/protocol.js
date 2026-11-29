"use strict";
/**
 * 同花顺(THS/核新) 协议帧层。
 *
 * PC 客户端(hexin.exe 9.x) 的行情通道 = 私有 DNS 发现 + protobuf(datafeed SDK) + HDP/unifiedgw 传输，
 * 帧头布局未公开；而 `mobi2.hexin.cn:9528`（App 通道）的帧格式有公开逆向资料，结构如下：
 *
 *   偏移  0  u16   headLength（头部长度，实测 24）
 *   偏移  2  i32   id          （业务指令号）
 *   偏移  6  i32   type        （高 4 位加密类型，0x1000 位=snappy 压缩，低 4 位=业务分支）
 *   偏移 10  u16   frameId
 *   偏移 12  i32   pageId      （压缩包时=压缩前长度）
 *   偏移 16  i32   dataLength
 *   偏移 20  i32   textLength
 *
 * 同一连接按需 8 字节对齐填充；加密类型：0x10000000=DES、0x20000000=RSA、0x70000000=AES。
 * 依据：github.com/atomat/10jqka-API（header.py / constants.py）与 limitget/THS 的抓包笔记。
 *
 * 本模块只做“帧”的编解码与流切分，业务命令（登录/K线/分时）仍待补齐，
 * 因此 rawExchange（任意帧收发）是当前对接新命令的主入口。
 */

const { TcpError } = require("../transport/tcp-connection");

const HEADER_SIZE = 24;
const ALIGN = 8;
const DEFAULT_HOST = "mobi2.hexin.cn";
const DEFAULT_PORT = 9528;
const DEFAULT_PORTS = Object.freeze({ app: 9528, tunnel: 443, legacy: 8601, legacyBackup: 8001 });

/** 加密类型（type 高 4 位） */
const ENCRYPT = Object.freeze({ NONE: 0x00000000, DES: 0x10000000, RSA: 0x20000000, AES: 0x70000000 });
/** 压缩标志（type 的 0x1000 位） */
const COMPRESS_SNAPPY = 0x1000;

/**
 * 编码 24 字节头。
 * @param {{id:number,type?:number,frameId?:number,pageId?:number,dataLength?:number,textLength?:number}} header
 */
function encodeHeader(header) {
  const buf = Buffer.alloc(HEADER_SIZE);
  buf.writeUInt16LE(HEADER_SIZE, 0);
  buf.writeInt32LE(header.id | 0, 2);
  buf.writeInt32LE((header.type || 0) | 0, 6);
  buf.writeUInt16LE(header.frameId || 0, 10);
  buf.writeInt32LE(header.pageId || 0, 12);
  buf.writeInt32LE(header.dataLength || 0, 16);
  buf.writeInt32LE(header.textLength || 0, 20);
  return buf;
}

/** 解析 24 字节头（数据不足返回 null） */
function parseHeader(buffer) {
  if (buffer.length < HEADER_SIZE) return null;
  return {
    headLength: buffer.readUInt16LE(0),
    id: buffer.readInt32LE(2),
    type: buffer.readInt32LE(6),
    frameId: buffer.readUInt16LE(10),
    pageId: buffer.readInt32LE(12),
    dataLength: buffer.readInt32LE(16),
    textLength: buffer.readInt32LE(20),
    encryptType: buffer.readInt32LE(6) & 0xf0000000,
    compressed: (buffer.readInt32LE(6) & 0xf000) === COMPRESS_SNAPPY,
  };
}

/**
 * 组包：24 字节头 + 二进制数据 + 文本，默认补 0 到 8 字节对齐。
 * @param {object} header
 * @param {Buffer} [data]
 * @param {Buffer} [text]
 * @param {{pad?:boolean}} [options]
 */
function buildPacket(header, data, text, options = {}) {
  const dataBuf = data ? (Buffer.isBuffer(data) ? data : Buffer.from(data)) : Buffer.alloc(0);
  const textBuf = text ? (Buffer.isBuffer(text) ? text : Buffer.from(text)) : Buffer.alloc(0);
  const head = encodeHeader({ ...header, dataLength: dataBuf.length, textLength: textBuf.length });
  const packet = Buffer.concat([head, dataBuf, textBuf]);
  if (options.pad === false) return packet;
  const padding = (ALIGN - (packet.length % ALIGN)) % ALIGN;
  return padding ? Buffer.concat([packet, Buffer.alloc(padding)]) : packet;
}

/**
 * 从缓冲区切出一帧。
 * 负载长度按 dataLength + textLength 计（业务层若另有口径可传 options.lengthOf）。
 * 默认按 8 字节对齐消费（pad:false 可关闭）。
 * @returns {{header:object, data:Buffer, text:Buffer, consumed:number}|null}
 */
function parsePacket(buffer, options = {}) {
  const header = parseHeader(buffer);
  if (!header) return null;
  const computeLength = options.lengthOf || ((h) => h.dataLength + h.textLength);
  const payloadLength = computeLength(header);
  if (payloadLength < 0) throw new TcpError("BAD_FRAME", `帧负载长度为负: ${payloadLength}`);
  const consumed = HEADER_SIZE + payloadLength;
  if (buffer.length < consumed) return null;
  const payload = buffer.subarray(HEADER_SIZE, consumed);
  const dataLength = options.lengthOf ? payload.length : header.dataLength;
  // 同花顺按 8 字节对齐发送，默认把填充也消费掉，否则下一帧会错位
  const paddedLength = Math.ceil(consumed / ALIGN) * ALIGN;
  const frameConsumed = options.pad === false ? consumed : paddedLength;
  return {
    header,
    data: payload.subarray(0, dataLength),
    text: payload.subarray(dataLength),
    consumed: frameConsumed,
    paddedLength,
  };
}

/** 累积式帧读取器：把 TCP 字节流切成帧 */
class FrameReader {
  constructor(options = {}) {
    this.options = options;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const frame = parsePacket(this.buffer, this.options);
      if (!frame) break;
      frames.push(frame);
      this.buffer = this.buffer.subarray(frame.consumed);
    }
    return frames;
  }

  get pending() {
    return this.buffer.length;
  }
}

module.exports = {
  HEADER_SIZE,
  ALIGN,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_PORTS,
  ENCRYPT,
  COMPRESS_SNAPPY,
  encodeHeader,
  parseHeader,
  buildPacket,
  parsePacket,
  FrameReader,
};
