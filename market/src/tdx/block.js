"use strict";
/**
 * 通达信板块文件（.dat）解析。
 *
 * 格式（block_zs/gn/fg/dat 通用）：
 *   [0, 384)     文件头，跳过
 *   [384, 386)   u16 板块数量
 *   每条记录 2813 字节：
 *     +0    9 字节   板块名称（GBK，补 \0）
 *     +9    u16      成分股数量
 *     +11   u16      类型
 *     +13   2800 字节 成分股代码，每只 7 字节（ASCII，补 \0）
 *
 * 文件语义：block_zs.dat=行业/指数板块，block_gn.dat=概念，block_fg.dat=风格，
 * block.dat=综合（通达信默认板块文件）。
 */

const { decodeGbk, ProtocolError } = require("./protocol");

const HEADER_SIZE = 384;
const RECORD_SIZE = 2813;

/** 由文件名推断板块大类 */
function inferCategory(filename) {
  const name = String(filename || "");
  if (name.includes("gn")) return { code: 2, label: "概念" };
  if (name.includes("fg")) return { code: 3, label: "风格" };
  if (name.includes("zs")) return { code: 0, label: "指数/行业" };
  return { code: 9, label: "综合" };
}

/**
 * 解析板块文件。
 * @param {Buffer} buffer
 * @param {string} [filename]
 * @returns {Array<{name:string,count:number,type:number,codes:string[],category:number,categoryLabel:string}>}
 */
function parseBlockDat(buffer, filename = "") {
  if (!Buffer.isBuffer(buffer) || buffer.length < HEADER_SIZE + 2) return [];
  const total = buffer.readUInt16LE(HEADER_SIZE);
  const category = inferCategory(filename);
  const blocks = [];
  let pos = HEADER_SIZE + 2;
  for (let i = 0; i < total; i += 1) {
    if (pos + RECORD_SIZE > buffer.length) break;
    const name = decodeGbk(buffer.subarray(pos, pos + 9)).replace(/\0+$/, "").trim();
    const count = buffer.readUInt16LE(pos + 9);
    const type = buffer.readUInt16LE(pos + 11);
    const codes = [];
    const max = Math.min(count, 400); // 2800 / 7
    for (let j = 0; j < max; j += 1) {
      const raw = buffer.subarray(pos + 13 + j * 7, pos + 13 + (j + 1) * 7).toString("latin1").replace(/\0+$/, "").trim();
      if (/^\d{6}$/.test(raw)) codes.push(raw);
    }
    blocks.push({ name, count, type, codes, category: category.code, categoryLabel: category.label });
    pos += RECORD_SIZE;
  }
  return blocks;
}

module.exports = { HEADER_SIZE, RECORD_SIZE, inferCategory, parseBlockDat };
