"use strict";
/**
 * 同花顺 HTTP 行情兜底通道（非 TCP，仅作降级/校验用）。
 *
 * 端点：https://d.10jqka.com.cn/...
 * - 日线：/v6/line/hs_{code}/01/last.js  → JSONP，data 为
 *   `日期,开,高,低,收,量,额,换手,...;` 的字符串
 * - 分时：/v6/time/hs_{code}/last.js    → data 为
 *   `时间,价,累计量?,均价,量;...`（字段口径见代码注释）
 * - 盘口：/v2/realhead/hs_{code}/last.js → items 为数字键字典
 *
 * 仅需 User-Agent + Referer，无需 cookie/hexin-v；但属非公开接口，可能随时限流或变更，
 * 生产环境请限速、缓存并准备多源降级。
 */

const DEFAULT_HEADERS = Object.freeze({
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Referer: "http://stockpage.10jqka.com.cn/",
});

const BASE = "https://d.10jqka.com.cn";

class ThsHttpError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "ThsHttpError";
    this.code = code;
    Object.assign(this, extra);
  }
}

/** 6 位代码 → 同花顺行情代码（hs_600519） */
function toHsCode(code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new ThsHttpError("BAD_ARGUMENT", `证券代码必须是 6 位数字: ${code}`);
  }
  return "hs_" + code;
}

/** 拉取并解析 JSONP（形如 cb({...})） */
async function fetchJsonp(url, options = {}) {
  const response = await fetch(url, { headers: { ...DEFAULT_HEADERS, ...(options.headers || {}) } });
  if (!response.ok) {
    throw new ThsHttpError("HTTP_STATUS", `${url} 返回 ${response.status}`, { status: response.status });
  }
  const text = await response.text();
  const start = text.indexOf("(");
  const end = text.lastIndexOf(")");
  if (start < 0 || end <= start) {
    throw new ThsHttpError("BAD_JSONP", `${url} 不是 JSONP 响应: ${text.slice(0, 120)}`);
  }
  try {
    return { payload: JSON.parse(text.slice(start + 1, end)), raw: text };
  } catch (error) {
    throw new ThsHttpError("BAD_JSON", `${url} JSON 解析失败: ${error.message}`, { cause: error });
  }
}

/**
 * 日线（最近约 140 个交易日）。
 * @param {string} code 6 位代码
 * @param {{period?:string}} [options] period 默认 "01"（日线）；"11"=60 分钟
 * @returns {Promise<{code:string,name:string,total:number,bars:Array<object>}>}
 */
async function fetchDailyKline(code, options = {}) {
  const hs = toHsCode(code);
  const period = options.period || "01";
  const { payload } = await fetchJsonp(`${BASE}/v6/line/${hs}/${period}/last.js`);
  // v6/line 把条目直接放在顶层（year/data/total...），与 v6/time 的 hs_ 嵌套不同
  const entry = payload[hs] || payload;
  const data = typeof entry.data === "string" ? entry.data : "";
  const bars = [];
  for (const record of data.split(";")) {
    if (!record) continue;
    const parts = record.split(",");
    if (parts.length < 7) continue;
    const [date, open, high, low, close, volume, amount] = parts;
    bars.push({
      date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
      dateRaw: date,
      open: Number(open),
      high: Number(high),
      low: Number(low),
      close: Number(close),
      vol: Number(volume), // 单位：手
      amount: Number(amount), // 单位：元
    });
  }
  return { code, name: entry.name || "", total: Number(entry.total || bars.length), bars };
}

/**
 * 当日分时。
 * data 记录：`时间,价,累计成交额?,均价,成交量`（同花顺 v6 口径，字段 3 含义存疑，原样保留）
 * @param {string} code
 */
async function fetchMinuteTime(code) {
  const hs = toHsCode(code);
  const { payload } = await fetchJsonp(`${BASE}/v6/time/${hs}/last.js`);
  const entry = payload[hs] || {};
  const points = [];
  for (const record of String(entry.data || "").split(";")) {
    if (!record) continue;
    const parts = record.split(",");
    if (parts.length < 5) continue;
    const [time, price, amountRaw, avgPrice, vol] = parts;
    points.push({
      time: `${time.slice(0, 2)}:${time.slice(2, 4)}`,
      price: Number(price),
      amountRaw: Number(amountRaw),
      avgPrice: Number(avgPrice),
      vol: Number(vol),
    });
  }
  return {
    code,
    name: entry.name || "",
    date: entry.date || null,
    preClose: entry.pre == null ? null : Number(entry.pre),
    points,
  };
}

/**
 * 盘口快照（items 为数字键字典，字段含义未公开，原样返回 + 数值化）。
 * @param {string} code
 */
async function fetchRealhead(code) {
  const hs = toHsCode(code);
  const { payload } = await fetchJsonp(`${BASE}/v2/realhead/${hs}/last.js`);
  const items = {};
  for (const [key, value] of Object.entries(payload.items || {})) {
    const numeric = Number(value);
    items[key] = value === "" || Number.isNaN(numeric) ? value : numeric;
  }
  return { code, items };
}

module.exports = { ThsHttpError, toHsCode, fetchJsonp, fetchDailyKline, fetchMinuteTime, fetchRealhead, DEFAULT_HEADERS };
