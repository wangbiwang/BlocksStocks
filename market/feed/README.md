# TDX-only 数据层（零 HTTP / 零爬虫）

全部数据来自**通达信 7709 二进制协议**（与客户端同款握手），不访问问财/同花顺/腾讯任何 HTTP 接口。

- 日线：全市场 ~4420 只，260 根/只，指标自算（MA5/10/21/60、MACD、量比、缺口、连板、前 5 日高点）
- 分钟线：全市场 ~4410 只 × 240 点（09:31–11:30 / 13:01–15:00），每日一份
- 板块：行业 145 + 概念 269 + 风格 161 + 指数成分 117，等权合成板块指数
- 扫描：板块 7 项强度打分 + 涨停梯队 + 个股候选（封板时间、09:35 可成交判断）

## 用法

```bash
# 一键：日线 + 分钟线 + 扫描（最新交易日）
node market/feed/tdx-feed.js daily --concurrency 10

# 分步
node market/feed/tdx-feed.js sync   --date 20261203 --concurrency 10   # 日线，~26s
node market/feed/tdx-feed.js minute --date 20261203 --concurrency 10   # 分钟，~74s
node market/feed/tdx-feed.js names                                      # 证券名称缓存（~52k 条，16s）
node market/feed/tdx-feed.js scan   --date 20261203 --top 20

# 断点续跑（失败/中断后只补缺失的股票）
node market/feed/tdx-feed.js sync --date 20261203 --resume

# 过滤：只要 09:35 可成交、且连板数 >= 2
node market/feed/tdx-feed.js scan --date 20261203 --require-0935 --min-boards 2
```

产物在 `data/tdx-feed/`（已 gitignore）：

| 文件 | 大小 | 内容 |
|---|---|---|
| `daily-<date>.json` | ~6 MB | close/open/prevClose/chg/gapPct/vol/volRatio/high5/breakout5/limitPrice/limitUp/boards + MA/MACD + 60 日 close/open/high 序列 |
| `minute-<date>.json` | ~11 MB | 每只 240 个 `[price, vol]` 点 |
| `scan-<date>.json` | ~50 KB | 市场概况 + 强/观察板块 + 候选个股（含股票名称） |
| `names.json` | ~1.5 MB | 代码 → 名称（52k 条，含指数/基金） |

## 板块强度（7 项，7/7 为强，5–6 为观察）

板块指数 = 成分股等权收益链式合成（60 日）：

1. `aboveMA21` 指数站上 21 日均线
2. `maUp` MA5 > MA21
3. `chg5Up` 5 日涨幅 > 3%
4. `breadthOk` 当日上涨家数占比 ≥ 55%
5. `limitUpOk` 当日涨停家数 ≥ 1
6. `todayUp` 当日板块涨幅 > 0.3%
7. `sustained` 3 日涨幅 > 0.5%（防单日脉冲）

输出附：3/5/10 日涨幅、RPS（板块间 5 日涨幅分位）、涨停梯队（首板/2 板/3 板+）、量比。

## 个股候选

强/观察板块内，满足：当日涨幅 ≥ 3%、收盘 ≥ MA5 ≥ MA10、MACD 柱 > 0、量比 ≥ 1。附加字段：

- `boards` 连板数、`limitTime` 首次封板时间（分钟线定位）
- `chg0935` / `chg1000`：09:35 / 10:00 相对昨收涨幅
- `canBuy0935`：09:35 时是否还能买入（未封板）
- `gapPct` 跳空缺口、`breakout5` 是否突破前 5 日高点

## 已知限制

- **无资金流/大单净额/热度排名**：通达信 7709 标准行情没有，用趋势+量能+板块广度+涨停梯队替代。
- **分钟线为 1 分钟粒度**；服务器对同一连接上的第二个分时请求不响应，因此每请求独立连接（约 50 只/秒）。
- 板块成分是**当前快照**，历史回测需按日快照。
- ST 过滤依赖通达信「ST板块」成分；板块数据由 `node market/scripts/blocks.js` 生成。

