/**
 * V11 卖出规则（可插拔）
 *
 * 外部调研（2026-09-15）对三条结论的裁决：
 *   - 「次日就走」：游资纪律（养家「隔日超短，不拖到第三天」）+ 学术涨停收益衰减曲线
 *     （第 5 日起反转）+ 社区大样本（第 5 日胜率仅 43.4%）—— 三方独立支持。
 *   - 「涨停不卖、走弱才卖」：规则本身被游资共识支持，但无人公开回测过；本项目 4 次独立否定。
 *   - 硬止损 −7%：间接证据（A 股短线强反转 → 常卖在反转点），默认禁用。
 *
 * T+1 与涨跌停约束在此实现：
 *   - 买入当日不可卖（T+1）
 *   - 一字跌停（open==high==low==close 且跌破跌停线）时无法成交，顺延
 */
'use strict';

/** 单日涨跌幅（相对前一交易日收盘） */
function dayPct(bars, k) {
  if (k <= 0) return NaN;
  const prev = bars[k - 1][2], cur = bars[k][2];
  return prev > 0 ? (cur / prev - 1) * 100 : NaN;
}

function isSealedDown(bars, k, limit) {
  const [, o, c, h, l] = bars[k];
  const p = dayPct(bars, k);
  return Math.abs(o - h) < 1e-6 && Math.abs(o - l) < 1e-6 && Math.abs(o - c) < 1e-6 && Number.isFinite(p) && p <= -(limit - 0.5);
}

function maAt(bars, k, n) {
  if (k - n + 1 < 0) return NaN;
  let s = 0;
  for (let t = k - n + 1; t <= k; t++) s += bars[t][2];
  return s / n;
}

const RULES = {
  hold_1d_open: { label: '次日开盘卖', kind: 'time', exit: 'open', day: 1 },
  hold_1d_close: { label: '次日收盘卖', kind: 'time', exit: 'close', day: 1 },
  hold_2d_close: { label: '持2日收盘卖', kind: 'time', exit: 'close', day: 2 },
  hold_3d_close: { label: '持3日收盘卖', kind: 'time', exit: 'close', day: 3 },
  hold_5d_close: { label: '持5日收盘卖', kind: 'time', exit: 'close', day: 5 },
  limitup_hold: { label: '涨停不卖·走弱次日开盘卖', kind: 'limitup' },
  stop3: { label: '盘中破-3%即卖', kind: 'stop', stop: 3 },
  stop5: { label: '盘中破-5%即卖', kind: 'stop', stop: 5 },
  stop5_nextopen: { label: '破-5%后次日开盘卖', kind: 'stop', stop: 5, nextOpen: true },
  tp15: { label: '浮盈15%即止盈', kind: 'tp', tp: 15 },
  tp15_nextopen: { label: '达+15%后次日开盘卖', kind: 'tp', tp: 15, nextOpen: true },
  break_ma5: { label: '收盘破5日线次日开盘卖', kind: 'ma5' },
};

/**
 * @param {Array} bars 该股全部日线（升序）[idx,open,close,high,low]
 * @param {number} i0  信号日在 bars 中的下标
 * @param {string} ruleKey
 * @param {number} entry 买入价
 * @param {number} limit 涨停幅度（9.5 / 19.5）
 * @param {object} opts { hardStopLoss, maxHold }
 * @returns {{exitPrice:number, hold:number, reason:string}|null}
 *
 * ⚠ 修复记录（2026-09-15）：初版在「窗口内未触发」时回退到「持有到数据末尾卖出」，
 *   导致一笔交易被记成持有 456~609 天、收益 +411%，把所有非时间型规则的均值全部污染。
 *   现在一律以 i0 + maxHold 为硬上限平仓。
 */
function simulate(bars, i0, ruleKey, entry, limit, opts = {}) {
  const rule = RULES[ruleKey];
  if (!rule) return null;
  const maxHold = opts.maxHold || 10;
  const hardStop = Number.isFinite(opts.hardStopLoss) ? opts.hardStopLoss : -99;
  const last = bars.length - 1;
  const cap = Math.min(last, i0 + maxHold);          // 硬上限平仓位
  const at = (k) => (k <= last ? bars[k] : null);
  if (cap <= i0) return null;                        // 没有后续交易日

  const hardStopHit = (k) => {
    const b = at(k); if (!b) return null;
    const stopPrice = entry * (1 + hardStop / 100);
    if (b[4] <= stopPrice) return Math.max(b[1], Math.min(stopPrice, b[3]));
    return null;
  };
  const settle = (k, reason) => ({ exitPrice: bars[k][2], hold: k - i0, reason });

  if (rule.kind === 'time') {
    for (let k = i0 + rule.day; k <= cap; k++) {
      if (isSealedDown(bars, k, limit)) continue;          // 一字跌停卖不出，顺延
      const hs = hardStopHit(k);
      if (hs != null) return { exitPrice: hs, hold: k - i0, reason: 'hard_stop' };
      return { exitPrice: rule.exit === 'open' ? bars[k][1] : bars[k][2], hold: k - i0, reason: rule.exit };
    }
    return settle(cap, 'end');
  }

  for (let k = i0 + 1; k <= cap; k++) {
    const hs = hardStopHit(k);
    if (hs != null) return { exitPrice: hs, hold: k - i0, reason: 'hard_stop' };
    const b = bars[k];
    const p = dayPct(bars, k);

    if (rule.kind === 'limitup') {
      const sealedUp = Math.abs(b[2] - b[3]) < 1e-6 && Number.isFinite(p) && p >= limit - 0.5;
      if (sealedUp) continue;                              // 涨停不卖
      if (isSealedDown(bars, k, limit)) continue;
      return { exitPrice: bars[k][1], hold: k - i0, reason: '走弱次日开盘' };
    }

    if (rule.kind === 'stop') {
      const trig = entry * (1 - rule.stop / 100);
      if (b[4] <= trig) {
        const px = b[1] <= trig ? b[1] : trig;             // 跳空低开则按开盘价
        if (!rule.nextOpen) return { exitPrice: px, hold: k - i0, reason: `破-${rule.stop}%` };
        const nx = k + 1;
        if (nx <= cap && !isSealedDown(bars, nx, limit)) return { exitPrice: bars[nx][1], hold: nx - i0, reason: `破-${rule.stop}%次日开` };
        return { exitPrice: px, hold: k - i0, reason: `破-${rule.stop}%` };
      }
    }

    if (rule.kind === 'tp') {
      const trig = entry * (1 + rule.tp / 100);
      if (b[3] >= trig) {
        const px = b[1] >= trig ? b[1] : trig;
        if (!rule.nextOpen) return { exitPrice: px, hold: k - i0, reason: `+${rule.tp}%` };
        const nx = k + 1;
        if (nx <= cap && !isSealedDown(bars, nx, limit)) return { exitPrice: bars[nx][1], hold: nx - i0, reason: `+${rule.tp}%次日开` };
        return { exitPrice: px, hold: k - i0, reason: `+${rule.tp}%` };
      }
    }

    if (rule.kind === 'ma5') {
      const m = maAt(bars, k, 5);
      if (Number.isFinite(m) && b[2] < m) {
        const nx = k + 1;
        if (nx <= cap && !isSealedDown(bars, nx, limit)) return { exitPrice: bars[nx][1], hold: nx - i0, reason: '破5日线次日开' };
        return { exitPrice: bars[k][2], hold: k - i0, reason: '破5日线' };
      }
    }
  }
  return settle(cap, 'end');
}

/** 计成本后的净收益（%）：买价上浮、卖价下浮，双边佣金 */
function netReturn(entry, exitPrice, cost) {
  const c = (cost.commission || 0) + (cost.slippage || 0);
  const buy = entry * (1 + c);
  const sell = exitPrice * (1 - c);
  return (sell / buy - 1) * 100;
}

module.exports = { RULES, simulate, netReturn, dayPct, isSealedDown, maAt };
