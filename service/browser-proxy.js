/**
 * BlocksStocks 浏览器代理
 * Playwright Chromium → iwencai.com 同源 XHR（chameleon 自动注入 hexin-v）
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

// 缓存目录（绝对路径避免 __dirname 歧义）
const CACHE_DIR = path.join(__dirname, '../web/cache');
if (!fs.existsSync(CACHE_DIR)) {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (e) { console.log('Cache dir error:', e.message); }
}

const PORT = 3001;
const PROXY_FILE = path.join(__dirname, '../web/proxies.json');
const COOKIE_FILE = path.join(__dirname, '../data/iwencai-cookies.json');

// 优先使用显式指定的浏览器；否则复用系统 Chrome/Edge，最后回退到 Playwright 自带 Chromium
function resolveBrowserExecutable() {
  const programFiles = process.env.PROGRAMFILES || '';
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] || '';
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.BLOCKSSTOCKS_BROWSER_PATH,
    chromium.executablePath(),
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  return candidates.find(candidate => fs.existsSync(candidate));
}

const BROWSER_EXECUTABLE = resolveBrowserExecutable();

let browser, context, page;
let isReady = false;
let proxyIndex = 0;
let proxyList = [];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

// ===== 代理管理器 =====
const PROXY_SOURCES = [
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=10000&country=all',
  'https://www.proxynova.com/proxy-server-list/country-cn/',
];

async function fetchProxyList() {
  const all = [];
  // 加载本地缓存
  try {
    if (fs.existsSync(PROXY_FILE)) {
      const cached = JSON.parse(fs.readFileSync(PROXY_FILE, 'utf8'));
      if (Array.isArray(cached)) all.push(...cached);
    }
  } catch (e) {}

  // 抓取在线代理
  for (const url of PROXY_SOURCES) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const txt = await resp.text();
      const matches = txt.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}\b/g);
      if (matches) all.push(...matches);
    } catch (e) {
      console.log('Proxy fetch failed:', url.split('/').pop(), e.message.substring(0, 40));
    }
  }

  // 去重
  const unique = [...new Set(all)];
  if (unique.length > 0) {
    proxyList = unique;
    try { fs.writeFileSync(PROXY_FILE, JSON.stringify(proxyList, null, 2)); } catch (e) {}
    console.log('Proxy list:', proxyList.length, 'proxies');
  } else {
    console.log('No online proxies, using cached:', proxyList.length);
  }
}

function getNextProxy() {
  if (proxyList.length === 0) return null;
  const p = proxyList[proxyIndex % proxyList.length];
  proxyIndex++;
  return p;
}

async function initBrowser() {
  console.log('Starting browser...');
  console.log('Browser executable:', BROWSER_EXECUTABLE || 'Playwright default');

  // 尝试用代理启动（最多尝试 3 个代理）
  for (let attempt = 0; attempt < Math.max(1, proxyList.length); attempt++) {
    const proxy = proxyList.length > 0 ? getNextProxy() : null;
    if (proxy) console.log('Trying proxy:', proxy);

    try {
      browser = await chromium.launch({
        headless: true,
        ...(BROWSER_EXECUTABLE ? { executablePath: BROWSER_EXECUTABLE } : {}),
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          ...(proxy ? [`--proxy-server=http://${proxy}`] : []),
        ],
      });

      context = await browser.newContext({
        userAgent: UA,
        viewport: { width: 1920, height: 1080 },
        ...(proxy ? { proxy: { server: `http://${proxy}` } } : {}),
      });


      // 注入问财登录 cookies（data/iwencai-cookies.json）
      try {
        if (fs.existsSync(COOKIE_FILE)) {
          const cookies = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
          if (Array.isArray(cookies) && cookies.length > 0) {
            await context.addCookies(cookies);
            console.log('已注入问财登录 cookies:', cookies.length, '条');
          }
        }
      } catch (e) { console.log('cookie 注入失败:', e.message); }
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
        window.chrome = { runtime: {} };
        Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
        Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] });
      });

      page = await context.newPage();
      page.on('pageerror', err => console.log('PAGE ERROR:', err.message));
      page.on('crash', () => {
    console.log('PAGE CRASHED! restarting...');
    isReady = false;
    // 自动重启
    (async () => {
      try { await browser.close(); } catch (e) {}
      await new Promise(r => setTimeout(r, 3000));
      await initBrowser();
    })();
  });
      page.on('console', msg => { if (msg.type() === 'error') console.log('PAGE CONSOLE ERROR:', msg.text()); });
      console.log('Loading iwencai.com...');
      for (let retry = 0; retry < 3; retry++) {
        try {
          await page.goto('https://www.iwencai.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
          break;
        } catch (e) {
          if (retry < 2) { console.log(`Retry ${retry + 1}/2: ${e.message?.substring(0,60)}`); await new Promise(r=>setTimeout(r,3000)); }
          else throw e;
        }
      }
      await page.waitForTimeout(5000);

      isReady = true;
      console.log('Ready' + (proxy ? ' via ' + proxy : ' (direct)'));

      setInterval(async () => {
        try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(4000); } catch (e) {}
      }, 30 * 60 * 1000);

      return; // 成功启动，退出重试循环
    } catch (e) {
      const msg = e.message || '';
      if (msg.includes('ERR_PROXY_CONNECTION_FAILED') || msg.includes('Forbidden') || msg.includes('403')) {
        console.log('Proxy failed, try next:', proxy || 'direct');
        try { if (browser) await browser.close(); } catch (ex) {}
        continue;
      }
      throw e; // 非代理错误，直接抛出
    }
  }
  if (!isReady) throw new Error('All proxies failed');
}

async function queryAPI(question, type = 'zhishu', perpage = 100, pageNum = 1, reloadAttempt = 0) {
  if (!isReady) throw new Error('Not ready');

  try {
    const result = await page.evaluate(async (params) => {
      // 第一步：发起查询
      // 2026-09 起问财把选股接口迁到 /unifiedwap/... 且请求体改成 form-urlencoded；
      // 旧的 /customized/chart/get-robot-data 会返回 JSON 格式的 404，容易被误当成“成功但无数据”
      const firstResp = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/unifiedwap/unified-wap/v2/result/get-robot-data', true);
        xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
        xhr.timeout = 20000;
        xhr.onload = () => {
          try { resolve(JSON.parse(xhr.responseText)); }
          catch (e) {
            const preview = (xhr.responseText || '').substring(0, 300);
            reject(new Error('iwencai返回非JSON: ' + preview));
          }
        };
        xhr.onerror = () => reject(new Error('network error'));
        xhr.ontimeout = () => reject(new Error('timeout'));
        xhr.send(new URLSearchParams({
          question: params.question,
          source: 'Ths_iwencai_Xuangu',
          version: '2.0',
          secondary_intent: params.type,
          rsh: '',
          page: String(params.pageNum),
          perpage: String(params.perpage),
          log_info: '{"input_type":"typewrite"}',
          add_info: '{"urp":{"scene":1,"company":1,"business":1},"contentType":"json","searchInfo":true}',
        }).toString());
      });

      if (firstResp.status_code !== 0) {
        // 网关/风控的错误响应没有 status_msg，把能拿到的原因带出去，别再静默返回空
        const reason = firstResp.status_msg || firstResp.error || firstResp.message || 'iwencai响应异常';
        return { status: 200, data: [], _raw: firstResp, error: reason };
      }

      // 遍历所有组件，找第一个有数据的 xuangu_tableV1
      const comps = firstResp?.data?.answer?.[0]?.txt?.[0]?.content?.components || [];
      let comp = comps[0], showType = '', footerUrl = '', datas = [];
      for (const c of comps) {
        if (c.data?.datas?.length > 0 && (c.show_type === 'xuangu_tableV1' || c.show_type === 'common')) {
          comp = c; datas = c.data.datas; showType = c.show_type;
          footerUrl = c.config?.other_info?.footer_info?.url || '';
          break;
        }
      }

      // 非 xuangu_tableV1 或第一页：直接返回
      if (showType !== 'xuangu_tableV1' || params.pageNum === 1) {
        return { status: 200, data: datas, _raw: firstResp };
      }

      // xuangu_tableV1 分页：使用 footer URL
      if (!footerUrl) {
        return { status: 200, data: [], _raw: firstResp };
      }

      // 替换 footer URL 中的 page 参数
      const pagedUrl = footerUrl.replace(/page=\d+/, 'page=' + params.pageNum)
                               .replace(/perpage=\d+/, 'perpage=' + params.perpage);

      const pageResp = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', pagedUrl, true);
        xhr.timeout = 20000;
        xhr.onload = () => {
          try { resolve(JSON.parse(xhr.responseText)); }
          catch (e) {
            const preview = (xhr.responseText || '').substring(0, 300);
            reject(new Error('iwencai返回非JSON: ' + preview));
          }
        };
        xhr.onerror = () => reject(new Error('network error'));
        xhr.ontimeout = () => reject(new Error('timeout'));
        xhr.send();
      });

      // 提取数据（footer URL 响应）
      const footerDatas = pageResp?.answer?.components?.[0]?.data?.datas
        || pageResp?.data?.list
        || [];
      return { status: 200, data: Array.isArray(footerDatas) ? footerDatas : [], _raw: pageResp };

    }, { question, type, perpage, pageNum });

    return result;
  } catch (err) {
    if (reloadAttempt >= 1) {
      console.log('Query failed after page reload:', err.message.substring(0, 120));
      throw err;
    }
    console.log('Query failed, reloading page:', err.message.substring(0, 120));
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(5000);
      return queryAPI(question, type, perpage, pageNum, reloadAttempt + 1);
    } catch {
      throw err;
    }
  }
}

// Express
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.get('/api/health', (req, res) => {
  res.json({ status: isReady ? 'ok' : 'initializing' });
});

app.post('/api/reload', async (req, res) => {
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(5000);
    res.json({ status: 'ok' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function extractDate(question) {
  // 先找 "YYYYMMDD 09:" → td 日期（q0 的格式）
  let m = question.match(/\b(\d{8}) 09:/);
  if (m) return m[1];
  // 再找 "YYYYMMDD涨跌幅" 但不跟"降序"（= td 日期）
  m = question.match(/\b(\d{8})涨跌幅(?!降序)/);
  if (m) return m[1];
  // 最后取第一个 8 位数字
  m = question.match(/\b(\d{8})\b/);
  return m ? m[1] : 'unknown';
}

function extractType(question) {
  if (question.includes('二级行业')) return '行业';
  if (question.includes('概念') && !question.includes('所属概念')) return '概念';
  return 'stock';
}

function cacheKey(question, type, perpage, page) {
  const td = extractDate(question);
  // 构建文件夹路径: {td}/{type}/{blockName}/
  let sub = '';
  if (type === 'stock' || question.includes('所属行业') || question.includes('所属概念')) {
    const m = question.match(/所属(行业|概念)包含([^;]+)/);
    const bt = m ? (m[1] === '行业' ? '行业' : '概念') : 'unknown';
    const bn = m ? m[2].replace(/[^a-zA-Z0-9_一-鿿]/g, '_').slice(0, 30) : 'all';
    sub = path.join(td, 'stock', `${bt}-${bn}`);
  } else {
    sub = path.join(td, extractType(question).replace(/[^a-zA-Z0-9_一-鿿]/g, '_'));
  }
  const dir = path.join(CACHE_DIR, sub);
  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { console.log('Cache mkdir error:', e.message); }
  }
  // 文件名用 hash
  const s = `${type}|${perpage}|${page}|${question}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) { h = ((h << 5) - h) + s.charCodeAt(i); h |= 0; }
  const sig = question.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 30);
  return path.join(dir, `${h}_q${page}_${sig}.json`);
}

app.post('/api/query', async (req, res) => {
  const { question, type, perpage, page, nocache } = req.body;
  if (!question) return res.status(400).json({ error: 'missing question' });
  const cacheFile = cacheKey(question, type || 'zhishu', perpage || 100, page || 1);

  // 非重试 + 有缓存 → 直接返回
  if (!nocache && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      cached._cached = true;
      console.log('Cache hit:', path.basename(cacheFile));
      return res.json(cached);
    } catch (e) {
      console.log('Cache read error, re-fetch:', e.message);
    }
  }

  try {
    const start = Date.now();
    const result = await queryAPI(question, type || 'zhishu', perpage || 100, page || 1);
    result.latency = Date.now() - start;
    result._cached = false;

    // 成功且非重试 → 保存缓存
    if (result.data && result.data.length > 0) {
      try {
        const dataStr = JSON.stringify(result, null, 2);
        fs.writeFileSync(cacheFile, dataStr, 'utf8');
        console.log('Cache saved:', path.basename(cacheFile), 'size:', dataStr.length);
      } catch (e) {
        console.log('Cache write error:', path.basename(cacheFile), e.message);
      }
    } else {
      console.log('Cache skip - no data:', typeof result.data, result.data ? result.data.length : 0);
    }

    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});


// ===== 日K数据（同花顺公开行情端点，服务端代理并缓存） =====
const KLINE_CACHE = new Map();
const KLINE_INFLIGHT = new Map();
const KLINE_TTL_MS = 5 * 60 * 1000;
const KLINE_ALL_CACHE = new Map();
const KLINE_ALL_INFLIGHT = new Map();
const KLINE_BEFORE_BARS = 120;
const KLINE_AFTER_BARS = 30;
const KLINE_REQUEST_GAP_MS = 600;
const KLINE_MAX_ATTEMPTS = 3;
let klineQueue = Promise.resolve();
let klineLastRequestAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function enqueueKlineRequest(task) {
  const run = klineQueue.then(async () => {
    const wait = Math.max(0, klineLastRequestAt + KLINE_REQUEST_GAP_MS - Date.now());
    if (wait > 0) await sleep(wait);
    klineLastRequestAt = Date.now();
    return task();
  });
  klineQueue = run.catch(() => {});
  return run;
}

async function requestThsAllBars(url) {
  for (let attempt = 1; attempt <= KLINE_MAX_ATTEMPTS; attempt += 1) {
    let text = null;
    let httpStatus = 0;

    // 优先复用已登录的 Chrome 页面请求：同花顺会按 TLS/浏览器指纹区别对待 Node 直连
    if (page && isReady) {
      try {
        const viaBrowser = await page.evaluate(async (target) => {
          try {
            const resp = await fetch(target, { credentials: 'omit', cache: 'no-store' });
            return { ok: resp.ok, status: resp.status, text: await resp.text() };
          } catch (err) {
            return { ok: false, status: 0, error: err?.message || String(err) };
          }
        }, url);
        httpStatus = viaBrowser.status || 0;
        if (viaBrowser.ok) text = viaBrowser.text;
      } catch (err) {
        console.log('[kline] browser fetch unavailable:', err.message.substring(0, 80));
      }
    }

    // 浏览器通道不可用时回退到 Node 直连
    if (text === null) {
      let resp;
      try {
        resp = await fetch(url, {
          headers: {
            'User-Agent': UA,
            Referer: 'https://q.10jqka.com.cn/',
            Accept: '*/*',
            'Accept-Language': 'zh-CN,zh;q=0.9',
          },
          signal: AbortSignal.timeout(12000),
        });
      } catch (err) {
        if (attempt >= KLINE_MAX_ATTEMPTS) throw err;
        await sleep(800 * attempt);
        continue;
      }
      httpStatus = resp.status;
      if (resp.ok) text = await resp.text();
      else await resp.text().catch(() => {});
    }

    if (text !== null) {
      try {
        return parseThsAllPayload(text);
      } catch (err) {
        if (attempt >= KLINE_MAX_ATTEMPTS) throw err;
        await sleep(800 * attempt);
        continue;
      }
    }

    if ([403, 429, 500, 502, 503, 504].includes(httpStatus) && attempt < KLINE_MAX_ATTEMPTS) {
      console.log(`[kline] HTTP ${httpStatus}, retry ${attempt}/${KLINE_MAX_ATTEMPTS - 1}:`, url.split('/').slice(-2).join('/'));
      await sleep(1200 * attempt + Math.floor(Math.random() * 250));
      continue;
    }
    throw new Error(`日K数据源 HTTP ${httpStatus || '网络错误'}`);
  }
  throw new Error('日K数据源请求失败');
}

function parseThsAllPayload(text) {
  const left = text.indexOf('(');
  const right = text.lastIndexOf(')');
  if (left < 0 || right <= left) throw new Error('日K响应格式异常');
  const payload = JSON.parse(text.slice(left + 1, right));
  const factor = Number(payload.priceFactor) || 100;
  const dateTokens = String(payload.dates || '').split(',');
  const priceTokens = String(payload.price || '').split(',');
  const volumeTokens = String(payload.volumn || '').split(',');
  const years = Array.isArray(payload.sortYear) ? payload.sortYear : [];
  const bars = [];
  let index = 0;

  for (const [year, count] of years) {
    for (let i = 0; i < Number(count); i += 1, index += 1) {
      const date = `${year}${String(dateTokens[index] || '').padStart(4, '0')}`;
      const base = Number(priceTokens[index * 4]);
      const openDiff = Number(priceTokens[index * 4 + 1]);
      const highDiff = Number(priceTokens[index * 4 + 2]);
      const closeDiff = Number(priceTokens[index * 4 + 3]);
      const low = base / factor;
      const open = (base + openDiff) / factor;
      const high = (base + highDiff) / factor;
      const close = (base + closeDiff) / factor;
      if (!/^\d{8}$/.test(date) || ![open, high, low, close].every(Number.isFinite)) continue;
      bars.push({
        date,
        open: Number(open.toFixed(3)),
        high: Number(high.toFixed(3)),
        low: Number(low.toFixed(3)),
        close: Number(close.toFixed(3)),
        volume: Number(volumeTokens[index]) || 0,
        amount: 0,
      });
    }
  }

  if (!bars.length) throw new Error('未获取到日K数据');
  return { name: payload.name || '', bars };
}

function normalizeTradeDate(input) {
  const value = String(input || '').trim().replace(/-/g, '');
  if (!/^\d{8}$/.test(value)) return '';
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return '';
  return value;
}

function currentShanghaiDate() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace(/-/g, '');
}

async function fetchThsAllBars(kind, code) {
  const cacheKey = `${kind}:${code}`;
  const now = Date.now();
  const cached = KLINE_ALL_CACHE.get(cacheKey);
  if (cached && cached.expires > now) return cached;

  let pending = KLINE_ALL_INFLIGHT.get(cacheKey);
  if (!pending) {
    const prefix = kind === 'stock' ? 'hs' : '48';
    const url = `https://d.10jqka.com.cn/v6/line/${prefix}_${code}/01/all.js`;
    pending = enqueueKlineRequest(() => requestThsAllBars(url))
      .then((data) => {
        KLINE_ALL_CACHE.set(cacheKey, { ...data, expires: Date.now() + KLINE_TTL_MS });
        return data;
      })
      .finally(() => KLINE_ALL_INFLIGHT.delete(cacheKey));
    KLINE_ALL_INFLIGHT.set(cacheKey, pending);
  }
  return pending;
}

async function fetchThsKlineWindow(kind, code, anchorDate) {
  const { name, bars } = await fetchThsAllBars(kind, code);

  let anchorIndex = bars.findIndex((bar) => bar.date === anchorDate);
  const foundAnchor = anchorIndex >= 0;
  if (!foundAnchor) anchorIndex = bars.findIndex((bar) => bar.date > anchorDate);
  if (anchorIndex < 0) anchorIndex = bars.length;

  const start = Math.max(0, anchorIndex - KLINE_BEFORE_BARS);
  const end = foundAnchor
    ? Math.min(bars.length, anchorIndex + KLINE_AFTER_BARS + 1)
    : Math.min(bars.length, anchorIndex + KLINE_AFTER_BARS);
  const windowBars = bars.slice(start, end);
  if (!windowBars.length) throw new Error('所选日期附近暂无日K数据');

  return {
    kind,
    code,
    name,
    anchorDate,
    anchorFound: foundAnchor,
    beforeCount: anchorIndex - start,
    afterCount: foundAnchor ? end - anchorIndex - 1 : end - anchorIndex,
    bars: windowBars,
  };
}

app.get('/api/kline', async (req, res) => {
  const kind = String(req.query.kind || '');
  const code = String(req.query.code || '');
  const rawDate = req.query.date == null || req.query.date === '' ? currentShanghaiDate() : req.query.date;
  const anchorDate = normalizeTradeDate(rawDate);
  if (!['stock', 'index'].includes(kind) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: '参数错误：kind 仅支持 stock/index，code 须为 6 位数字' });
  }
  if (!anchorDate) {
    return res.status(400).json({ error: '参数错误：date 须为 YYYYMMDD 或 YYYY-MM-DD' });
  }

  const cacheKey = `${kind}:${code}:${anchorDate}`;
  const now = Date.now();
  const cached = KLINE_CACHE.get(cacheKey);
  if (cached && cached.expires > now) {
    return res.json({ ...cached.data, cached: true });
  }

  try {
    let pending = KLINE_INFLIGHT.get(cacheKey);
    if (!pending) {
      pending = fetchThsKlineWindow(kind, code, anchorDate).finally(() => KLINE_INFLIGHT.delete(cacheKey));
      KLINE_INFLIGHT.set(cacheKey, pending);
    }
    const data = await pending;
    KLINE_CACHE.set(cacheKey, { data, expires: Date.now() + KLINE_TTL_MS });
    res.json({ ...data, cached: false });
  } catch (err) {
    console.log('[kline] fetch failed:', kind, code, err.message);
    res.status(502).json({ error: err.message || '日K数据获取失败' });
  }
});


// 预筛缓存保存
const PRESET_DIR = path.join(__dirname, '../data/preset');
app.post('/api/preset', (req, res) => {
  const { targetDate, blocks, stocks, meta } = req.body || {};
  if (!targetDate || !Array.isArray(blocks)) return res.status(400).json({ error: 'bad payload' });
  try {
    if (!fs.existsSync(PRESET_DIR)) fs.mkdirSync(PRESET_DIR, { recursive: true });
    const file = path.join(PRESET_DIR, `${targetDate}.json`);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...req.body, savedAt: new Date().toISOString() }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    res.json({ ok: true, file: `${targetDate}.json`, blocks: blocks.length, stocks: (stocks || []).length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// 盘前计划：落盘 data/plan/{sourceDate}.json
// ⚠ 文件名用「计划夜 sourceDate」，不用「计划指向 planDate」——
//    收盘后立刻做计划时，次一交易日尚不可知（交易日历里没有），用 planDate 命名会导致当天无法保存。
//    次日验证页按「所选日期的前一交易日」读取，正好命中这份文件。
// 计划对象由浏览器端组装并已做过无前视断言，
// 服务端只负责原子写入，不重新计算，避免两侧判据分叉。
const PLAN_DIR = path.join(__dirname, '../data/plan');
app.post('/api/plan', (req, res) => {
  const body = req.body || {};
  const key = body.sourceDate || body.planDate;
  if (!key || !Array.isArray(body.picks)) return res.status(400).json({ error: 'bad payload: sourceDate/picks 缺失' });
  if (body.noLookahead !== true) return res.status(400).json({ error: 'noLookahead 校验未通过，拒绝写入' });
  try {
    if (!fs.existsSync(PLAN_DIR)) fs.mkdirSync(PLAN_DIR, { recursive: true });
    const file = path.join(PLAN_DIR, `${key}.json`);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...body, savedAt: new Date().toISOString() }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    res.json({ ok: true, file: `${key}.json`, key, picks: body.picks.length, blocks: (body.blocks || []).length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/plan/:date', (req, res) => {
  const d = String(req.params.date || '');
  if (!/^\d{8}$/.test(d)) return res.status(400).json({ error: 'bad date' });
  const file = path.join(PLAN_DIR, `${d}.json`);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'plan not found', key: d });
  try { res.json(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// 数据目录
app.use('/data', express.static(path.join(__dirname, '../data')));
// 预筛缓存按需加载：没跑过「当日预筛」的日期不会有文件，
// 直接回空对象，前端当“没有预筛数据”处理，免得控制台刷 404
app.use('/data/preset', (req, res) => {
  res.type('application/json').send('{}');
});
// 当前前端
app.use(express.static(path.join(__dirname, '../web')));
// 手机版
app.use('/m', express.static(path.join(__dirname, '../web/mobile')));

async function start() {
  await fetchProxyList();
  await initBrowser();
  app.listen(PORT, () => {
    console.log('BlocksStocks ready: http://localhost:' + PORT);
  });
}

process.on('SIGINT', async () => {
  if (context) try { await context.close(); } catch {}
  if (browser) try { await browser.close(); } catch {}
  process.exit(0);
});

start();
