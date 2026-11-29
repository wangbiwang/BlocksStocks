"use strict";
/**
 * 通达信行业分类（TDXNHY）与个股归属解析。
 *
 * 两个来源：
 * 1) 行业树：本机 incon.dat 的 #TDXNHY 段，行格式 “T0101|煤炭”（GBK），三级树；
 * 2) 个股归属：服务器可下载的 tdxhy.cfg，行格式 “0|000001|T1001|||X500102”
 *    （市场|代码|通达信行业码|?|?|证监会行业码）。
 *
 * 组合后可得到“行业 → 成分股”（含上级行业自动汇总），并可挂上 881xxx 行业指数代码用于取板块行情。
 */

const { decodeGbk } = require("./protocol");

/** 解析 incon.dat 中的 #TDXNHY 行业树 */
function parseIndustryTree(buffer) {
  const text = decodeGbk(buffer);
  const start = text.indexOf("#TDXNHY");
  const section = start >= 0 ? text.slice(start) : text;
  const nextSection = section.indexOf("\n#", 1);
  const body = nextSection > 0 ? section.slice(0, nextSection) : section;
  const nodes = new Map();
  for (const line of body.split(/\r?\n/)) {
    const m = line.trim().match(/^(T\d{2,6})\|(.+)$/);
    if (!m) continue;
    const code = m[1];
    const name = m[2].trim();
    const level = code.length <= 3 ? 1 : code.length <= 5 ? 2 : 3;
    let parent = null;
    if (level === 2) parent = code.slice(0, 3);
    if (level === 3) parent = code.slice(0, 5);
    nodes.set(code, { code, name, level, parent, directMembers: [], members: [] });
  }
  for (const node of nodes.values()) {
    if (node.parent && !nodes.has(node.parent)) node.parent = null;
  }
  const roots = [...nodes.values()].filter((n) => !n.parent).map((n) => n.code);
  return { nodes, roots, size: nodes.size };
}

/** 解析 tdxhy.cfg 的个股→行业归属 */
function parseStockIndustry(buffer) {
  const text = buffer.toString("latin1");
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("|");
    if (parts.length < 3) continue;
    const market = Number(parts[0]);
    const code = (parts[1] || "").trim();
    const tCode = (parts[2] || "").trim();
    if (!/^\d{6}$/.test(code) || !/^T\d+$/.test(tCode)) continue;
    rows.push({ market, code, tCode, xCode: (parts[5] || "").trim() });
  }
  return rows;
}

/**
 * 行业树 + 个股归属 → 每个行业节点的成分股（子行业向上汇总）。
 * @param {{nodes:Map, roots:string[]}} tree
 * @param {Array<{market:number,code:string,tCode:string}>} stocks
 * @param {{indices?:Array<{code:string,name:string}>}} [options] 881xxx 行业指数，按名称挂接
 */
function buildIndustryBlocks(tree, stocks, options) {
  const opts = options || {};
  const nodes = new Map([...tree.nodes].map(([k, v]) => [k, Object.assign({}, v, { directMembers: [], members: [] })]));
  let mapped = 0;
  const unmappedT = new Set();
  for (const stock of stocks) {
    const node = nodes.get(stock.tCode);
    if (!node) { unmappedT.add(stock.tCode); continue; }
    node.directMembers.push(stock.code);
    mapped += 1;
  }
  const byLevel = [...nodes.values()].sort((a, b) => b.code.length - a.code.length);
  for (const node of byLevel) {
    node.members = [...new Set([...node.directMembers, ...node.members])];
    if (node.parent && nodes.has(node.parent)) nodes.get(node.parent).members.push(...node.members);
  }
  for (const node of nodes.values()) node.members = [...new Set(node.members)];
  const indexByName = new Map((opts.indices || []).map((i) => [i.name, i.code]));
  const blocks = [...nodes.values()]
    .map((n) => ({ code: n.code, name: n.name, level: n.level, parent: n.parent, indexCode: indexByName.get(n.name) || null, members: n.members }))
    .sort((a, b) => (a.code < b.code ? -1 : 1));
  return { blocks, mappedStocks: mapped, unmappedTreeCodes: [...unmappedT] };
}

module.exports = { parseIndustryTree, parseStockIndustry, buildIndustryBlocks };
