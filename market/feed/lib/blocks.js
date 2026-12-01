"use strict";
const fs = require("node:fs");
const path = require("node:path");

/** 读取 TDX 板块导出（market/scripts/blocks.js 的输出） */
function loadBlocks(file) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  return { industry: j.industry ? j.industry.blocks : [], concept: j.concept || [], style: j.style || [], index: j.index || [] };
}
function inferMarket(code) {
  if (/^(60|68)/.test(code)) return 1; // SH
  if (/^(00|30|20)/.test(code)) return 0; // SZ
  if (/^(8|4|9)/.test(code)) return 2; // BJ
  return null;
}
const isA = (code) => /^(60|00|30)\d{4}$/.test(code);
module.exports = { loadBlocks, inferMarket, isA };

