"use strict";
/**
 * 通达信数据派生：用“历史分时”合成日 K 线。
 *
 * 背景：该模块最初是因为「K 线命令被服务器空包拒绝」而写的替代方案；
 * 2026-11-25 修复 v6 握手后 K 线已可直接取（见 commands.js 的 SETUP_PACKETS），
 * 本模块保留用于：校验口径、或老服务器（只接受旧握手）场景下逐日合成开盘/最高/最低/收盘/成交量。
 *
 * 代价：每只股票每个交易日 1 次请求；适合小批量或增量补齐，不适合一次性全市场回补。
 */

const { KLINE } = require("./protocol");

/** 把一天的 240 个分时点合成一根日线 */
function aggregateMinuteToDaily(points) {
  if (!Array.isArray(points) || points.length === 0) return null;
  const prices = points.map((point) => point.price).filter((price) => Number.isFinite(price) && price > 0);
  if (prices.length === 0) return null;
  let vol = 0;
  for (const point of points) {
    if (Number.isFinite(point.vol)) vol += point.vol;
  }
  return {
    open: points[0].price,
    high: Math.max(...prices),
    low: Math.min(...prices),
    close: points[points.length - 1].price,
    vol,
    points: points.length,
  };
}

function normalizeDate(date) {
  const text = String(date).replace(/[^0-9]/g, "");
  if (!/^\d{8}$/.test(text)) throw new Error(`日期格式应为 YYYYMMDD 或 YYYY-MM-DD: ${date}`);
  return Number.parseInt(text, 10);
}

/**
 * 用历史分时合成多日 K 线。
 * @param {import("./client").TdxClient} client
 * @param {number} market 0=深 1=沪
 * @param {string} code 6 位代码
 * @param {Array<number|string>} dates 交易日列表（YYYYMMDD 或 YYYY-MM-DD）
 * @param {{concurrency?:number}} [options]
 * @returns {Promise<Array<{date:string,open:number,high:number,low:number,close:number,vol:number,points:number}>>}
 */
async function dailyBarsFromMinutes(client, market, code, dates, options = {}) {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));
  const results = [];
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= dates.length) return;
      const dateRaw = normalizeDate(dates[index]);
      const points = await client.getHistoryMinuteTimeData(market, code, dateRaw);
      const bar = aggregateMinuteToDaily(points);
      if (bar) {
        results.push({
          date: `${String(dateRaw).slice(0, 4)}-${String(dateRaw).slice(4, 6)}-${String(dateRaw).slice(6, 8)}`,
          dateRaw,
          ...bar,
        });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  results.sort((a, b) => a.dateRaw - b.dateRaw);
  return results;
}

/**
 * 取最近 N 个交易日的日线（用今日分时得不到历史，必须显式给日期）。
 * @param {import("./client").TdxClient} client
 * @param {number} market
 * @param {string} code
 * @param {Array<number|string>} dates
 */
async function recentDailyBars(client, market, code, dates) {
  return dailyBarsFromMinutes(client, market, code, dates);
}

module.exports = { aggregateMinuteToDaily, dailyBarsFromMinutes, recentDailyBars, KLINE };
