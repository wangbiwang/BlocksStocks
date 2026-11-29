# market —— 行情接入层（通达信 TCP 7709 / 同花顺）

为 BlocksStocks 后续取数准备的数据接入层：**零依赖、纯 Node.js**，把「连上本地通达信/同花顺并取到数据」拆成可测试的传输层、协议层与命令层。

> 2026-11-25 关键突破：通过**本地 TCP 中转抓包**定位到新版客户端的握手差异（v6 hello），
> 修复后通达信的 **K 线、五档报价、分时、逐笔全部可用**（此前只能取列表/分时）。详见「协议发现」。

---

## 现状一览（2026-11-25 实测）

| 通道 | 协议 | 状态 | 实测结果 |
|---|---|---|---|
| 通达信 证券数量/列表 | TCP 7709 | ✅ | 深 24745 / 沪 27912；列表 1000 条/页 |
| 通达信 K 线 / 指数 K 线 | 同上 `0x052d` | ✅ | 日线/周线等 12 种周期；指数含涨跌家数 |
| 通达信 五档报价 | 同上 `0x02006320` | ✅ | 价格/前收/五档/量额，多只证券一次取 |
| 通达信 今日分时 / 历史分时 | `0x051d` / `0x0fb4` | ✅ | 240 点/日；历史可回溯到 2020 年 |
| 通达信 逐笔成交 | `0x0fc5` / `0x0fb5` | ✅ | 当日 + 历史某日 |
| 同花顺 私有 DoH | TLS1.3 + h2 + RFC8484 | ✅ | `hq.ths123.com` 可解析（3~5 个 IP） |
| 同花顺 PC 行情数据面 | protobuf + HDP 私有传输 | ⚠️ 未通 | hq IP 对本机 443 全部 ETIMEDOUT |
| 同花顺 HTTP 兜底 | HTTPS JSONP | ✅ | 日线 140 条 / 分时 / 盘口 |

目录：

```
market/
├── src/
│   ├── index.js                     统一导出
│   ├── transport/tcp-connection.js  TCP 连接：按帧读、超时、统计
│   ├── tdx/
│   │   ├── protocol.js              帧头/变长整数/自定义浮点/日期 编解码
│   │   ├── commands.js              行情命令 + 握手包（含新版 v6 hello）
│   │   ├── client.js                TdxClient：握手、串行收发、故障转移、心跳、探测
│   │   ├── servers.js               从 connect.cfg 发现行情主站
│   │   └── derived.js               用历史分时合成日线（备用，K线已可直接取）
│   └── ths/
│       ├── discovery.js             安装目录/版本/端点发现
│       ├── protocol.js              24 字节帧头编解码
│       ├── client.js                ThsClient：连接、组帧、rawExchange
│       ├── doh.js                   私有 DoH 解析（RFC8484）
│       └── http-quote.js            HTTP JSONP 兜底行情
├── scripts/                         probe / demo / raw / relay / kline-derived / ths-demo
├── capture/                         抓包日志（.gitignore）
└── test/                            node:test 单测 25 项
```

---

## 快速开始

```bash
cd market
node scripts/probe.js                 # 体检：能力矩阵 + 同花顺端点 + HTTP 兜底
node scripts/demo.js 000001 0         # 取数示例：列表/分时/K线
node scripts/raw.js <hex报文>         # 发任意报文收原始响应（逆向/排障）
npm test                              # 25 项单测
```

```js
const { TdxClient, Market, Kline } = require("./market/src");

const client = new TdxClient();        // 自动读取 D:/new_tdx64/connect.cfg
await client.connect();                // v6 握手（失败自动回退旧版三包）

const bars = await client.getSecurityBars(Kline.DAY, Market.SZ, "000001", 0, 5);
const quotes = await client.getSecurityQuotes([[Market.SZ, "000001"], [Market.SH, "600519"]]);
const points = await client.getMinuteTimeData(Market.SZ, "000001");
const ticks = await client.getTransactionData(Market.SZ, "000001", 0, 10);
await client.close();
```

---

## 协议发现（2026-11-25）

问题：旧版 pytdx 握手（`0c 02 18 93 …` + setup3 的 GBK 串）在新服务器上只能取到
证券数量/列表/分时，K 线只回「总数 800、零记录」，五档回 0 条；pytdx / xmtdx 同样失败。

定位方法（可复现）：

1. 备份 `D:/new_tdx64/connect.cfg`，把 `[HQHOST]` 全部 IP 改成 `127.0.0.1:17709`；
2. 运行 `node scripts/relay.js --target <任意可用服务器>:7709` 做本地中转，双向字节写入 `capture/tdx-relay.log`；
3. 登录通达信并打开行情，日志里就出现新版客户端的真实握手：

```
客户端 -> 0c 00 00 00 00 00 02 00 02 00 15 00      (12 字节 hello, cmd 0x0015)
服务器 -> 427 字节, 内含 "Linux64  V6.755"          (版本/会话信息)
客户端 -> 0c 02 18 94 00 01 03 00 03 00 0d 00 02   (setup2, 与旧版相同)
```

结论与修复：

- 新版客户端用 **hello(0x0015) 替代旧的 setup1**，服务器据此把连接切到 v6 模式；
- 之后**旧命令字全部照常可用**（K线 0x052d、报价 0x02006320 等，报文格式不变）；
- 实测 `hello + setup2` 即可；多发旧版 setup3 反而会让 K 线重新变空，故默认不发，旧三包仅作兜底；
- 报价响应有一处细节变化：记录尾部的一个字段由变长改为 **2 字节定长**，不改会导致多只证券时后续记录错位（已修正并单测覆盖）。

---

## 板块 / 行业 / 概念数据（2026-11-26 实测）

通达信服务器提供板块文件下载（命令 `0x02c5` 元数据 + `0x06b9` 分片，单次 ≤30000 字节）：

| 数据 | 来源 | 规模 | 说明 |
|---|---|---|---|
| 概念板块 | `block_gn.dat` | 269 个板块 / 41,428 条成员 | 海南自贸、一带一路、人工智能…… |
| 风格板块 | `block_fg.dat` | 161 个 / 21,215 条 | 融资融券、专精特新、即将解禁…… |
| 指数成分 | `block_zs.dat` | 117 个 / 11,554 条 | 沪深300、创业板指、科创50…… |
| 行业分类 | `tdxhy.cfg`（服务器）+ `incon.dat`（本机安装目录） | 145 个行业节点 / 5,590 只股票 | 通达信 TDXNHY 三级行业树 |

行业节点可挂接 `881xxx` 行业指数（如 煤炭=881001、半导体=881319、银行=881385），
板块行情直接用 `client.getIndexBars(Kline.DAY, Market.SH, "881001", 0, 20)`。

导出脚本：

```bash
node market/scripts/blocks.js            # → data/tdx-blocks.json（约 0.8 MB）
KIDX=1 node market/scripts/blocks.js     # 同时扫描 881xxx 指数并挂到行业节点
TDX_HOME=D:/new_tdx64 node market/scripts/blocks.js
```

```js
const { tdxBlock, tdxTaxonomy } = require("market/src");
const blocks = (await client.getBlockList("block_gn.dat")).blocks; // [{name,count,codes,categoryLabel}]
const tree = tdxTaxonomy.parseIndustryTree(fs.readFileSync("D:/new_tdx64/incon.dat"));
const rows = tdxTaxonomy.parseStockIndustry((await client.downloadBlockFile("tdxhy.cfg")).buffer);
```

注意：板块文件是**当前快照**，服务器不提供历史成员；如需历史归属需自行按日快照。
## 已知限制

1. **同花顺 PC 行情数据面仍未打通**：私有 DoH 能解析 `hq.ths123.com`，但地址对 443 不可达；其上还有 HDP 帧头 + protobuf 登录两层私有协议。立即可用数据请走 `thsHttp`（`d.10jqka.com.cn` JSONP）。
2. **今日分时命令偶尔返回新格式**：`minute_time` 在某些服务器/时段返回带证券代码的新体，本层识别后自动回退 `history_minute_time`（实测当天同样 240 点），调用方无感。
3. **服务器稳定性参差**：部分节点对个别命令会有 8s 级延迟，客户端已做超时+重连+故障转移；批量取数建议 `maxAttempts` 与并发自行控制。
4. **复权需要自行计算**：通达信 7709 的 K 线是**不复权**原始价；`commands.xdxrInfo` 可取除权除息记录，`v11/data/fetch-kline.js` 已实现前复权（与旧腾讯 qfq 近期一致，历史段 ≤2% 基准差异）。
5. **合规提醒**：`d.10jqka.com.cn` 与客户端通道均为非公开接口，生产用途请走官方 API 并注意频率与授权。

---

## 下一步建议

1. 把 `market/src` 接到 `v11/data/fetch-kline.js` 的现有接口，用通达信 K 线替换腾讯 HTTP 源（同一份 OHLCV 口径，先做 1 天对齐验证）。
2. 用 `getSecurityQuotes` + `getMinuteTimeData` 做盘中实时面板（3~5 秒轮询，注意多服务器分摊）。
3. 若仍需同花顺特色数据（如问财/板块），继续用现有 v8 浏览器链路或官方 REST；本层 THS 只保留连接/帧/DoH 能力。
4. `scripts/relay.js` 保留为协议变更时的抓包工具：任何一次客户端升级后，重跑「中转 + 抓包 + 比对握手」即可。