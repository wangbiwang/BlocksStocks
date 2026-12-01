"use strict";
/** 纯技术指标（零依赖），输入均为「时间升序」数组 */
function sma(arr, n) {
  const out = new Array(arr.length).fill(null);
  let sum = 0;
  for (let i = 0; i < arr.length; i += 1) {
    sum += arr[i];
    if (i >= n) sum -= arr[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}
function ema(arr, n) {
  const k = 2 / (n + 1);
  const out = new Array(arr.length).fill(null);
  let prev = null;
  for (let i = 0; i < arr.length; i += 1) {
    prev = prev === null ? arr[i] : arr[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}
function macd(closes, fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast);
  const es = ema(closes, slow);
  const dif = closes.map((_, i) => (ef[i] === null || es[i] === null ? null : ef[i] - es[i]));
  const dea = ema(dif.map((x) => x || 0), signal);
  const hist = dif.map((x, i) => (x === null ? null : (x - dea[i]) * 2));
  return { dif, dea, hist };
}
const round = (x, d = 3) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);
const pct = (now, prev) => (prev ? round(((now / prev) - 1) * 100, 2) : null);
/** 由日线 close 序列算出一行指标 */
function indicators(closes) {
  const n = closes.length;
  const ma = (k) => (n >= k ? round(sma(closes, k)[n - 1], 3) : null);
  const m = macd(closes);
  return {
    close: round(closes[n - 1], 2),
    ma5: ma(5), ma10: ma(10), ma21: ma(21), ma60: ma(60),
    ma5Prev: n >= 6 ? round(sma(closes, 5)[n - 2], 3) : null,
    dif: round(m.dif[n - 1], 4), dea: round(m.dea[n - 1], 4), macdHist: round(m.hist[n - 1], 4),
    difPrev: n >= 2 ? round(m.dif[n - 2], 4) : null, histPrev: n >= 2 ? round(m.hist[n - 2], 4) : null,
  };
}
module.exports = { sma, ema, macd, indicators, round, pct };

