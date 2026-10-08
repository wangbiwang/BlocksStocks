/**
 * V11 盘前计划层 —— 无前视守卫
 *
 * 计划可信的唯一前提：计划对象里不得出现任何 planDate（含）之后的信息。
 * 本模块提供两道闸：
 *   1. 取数闸 —— 只允许取「纯日期槽位且 ≤ sourceDate」的数据；
 *      一切形如 'YYYYMMDD HH:MM' 的分时槽位（09:35 / 09:33 等）在计划层一律不可取。
 *   2. 断言闸 —— 对已组装好的计划对象做递归遍历，
 *      命中「未来槽位」或「td 派生字段名」即抛错，避免污染回放结果。
 */
'use strict';

const SLOT_RE = /^(\d{8})(?: (\d{2}:\d{2}))?$/;

/* 计划对象里绝对不允许出现的关键字：全部是 td（信号日）派生量 */
const TD_FORBIDDEN_KEYS = [
  'chg0935', 'chg0933', 'flow0935', 'dde0935', 'flow0933', 'dde0933',
  'delta', 'aboveOpen', 'openGapPct', 'isLimit0935', 'rank0935',
  'blockRank0935', 'tradeable', 'nStrongBlocks', 'marketOk',
];

/* 分时槽位后缀：计划层一律禁用（09:35 的那根 K 线属于 planDate） */
const INTRADAY_RE = /^\d{8} \d{2}:\d{2}$/;

function isPureDateSlot(k) {
  const m = String(k).match(SLOT_RE);
  return !!m && m[2] === undefined;
}

/**
 * 从面板 series 中取出「≤ uptoDate 的纯日期槽位」（不含任何分时槽位）
 * @param {object} series  e.g. panel.blocks[code].series / stockPanel.codes[code].series
 * @param {string} uptoDate YYYYMMDD
 * @returns {{slots:string[], dropped:string[], has:(d:string)=>boolean, at:(d:string)=>object|null}}
 */
function dailySlotsUpto(series, uptoDate) {
  const slots = [];
  const dropped = [];
  for (const k of Object.keys(series || {})) {
    if (INTRADAY_RE.test(k)) { dropped.push(k); continue; }
    if (!isPureDateSlot(k)) continue;
    if (uptoDate && k > uptoDate) { dropped.push(k); continue; }
    slots.push(k);
  }
  slots.sort();
  return {
    slots,
    dropped,
    has: (d) => Object.prototype.hasOwnProperty.call(series || {}, d),
    at: (d) => (series && series[d]) || {},
  };
}

/**
 * 取某个纯日期槽位的字段对象；若该槽位是分时槽位或晚于 uptoDate 则返回 null
 */
function fieldAt(series, slot, uptoDate) {
  if (!isPureDateSlot(slot)) return null;
  if (uptoDate && slot > uptoDate) return null;
  const v = series ? series[slot] : null;
  return v && typeof v === 'object' ? v : null;
}

/**
 * 递归断言计划对象里没有前视信息
 * @throws {Error} 命中未来槽位或 td 派生字段名
 */
function assertNoLookahead(node, planDate, path) {
  const p = path || '$';
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) assertNoLookahead(node[i], planDate, `${p}[${i}]`);
    return;
  }
  for (const k of Object.keys(node)) {
    const key = String(k);
    if (INTRADAY_RE.test(key)) {
      throw new Error(`[no-lookahead] 计划对象含分时槽位 ${key} @ ${p}`);
    }
    const m = key.match(SLOT_RE);
    if (m && planDate && key >= planDate) {
      throw new Error(`[no-lookahead] 计划对象含未来/当日槽位 ${key} @ ${p}（planDate=${planDate}）`);
    }
    if (TD_FORBIDDEN_KEYS.includes(key)) {
      throw new Error(`[no-lookahead] 计划对象含 td 派生字段 ${key} @ ${p}`);
    }
    assertNoLookahead(node[k], planDate, `${p}.${key}`);
  }
}

/** 供测试与报告使用：返回违规清单（不抛错） */
function findLookahead(node, planDate) {
  const bad = [];
  const walk = (n, p) => {
    if (n === null || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach((x, i) => walk(x, `${p}[${i}]`)); return; }
    for (const k of Object.keys(n)) {
      const key = String(k);
      if (INTRADAY_RE.test(key)) bad.push({ path: `${p}.${key}`, why: 'intraday-slot' });
      else {
        const m = key.match(SLOT_RE);
        if (m && planDate && key >= planDate) bad.push({ path: `${p}.${key}`, why: 'future-slot' });
      }
      if (TD_FORBIDDEN_KEYS.includes(key)) bad.push({ path: `${p}.${key}`, why: 'td-field' });
      walk(n[k], `${p}.${key}`);
    }
  };
  walk(node, '$');
  return bad;
}

module.exports = {
  SLOT_RE, TD_FORBIDDEN_KEYS, INTRADAY_RE,
  isPureDateSlot, dailySlotsUpto, fieldAt, assertNoLookahead, findLookahead,
};
