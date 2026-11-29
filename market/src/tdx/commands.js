"use strict";
/**
 * 通达信行情命令表：请求构造（build）与响应解析（parse）。
 *
 * 每条命令都是纯函数对象 `{ name, build(), parse(body) }`，不含任何 IO，
 * 由 src/tdx/client.js 负责收发、超时与重连，便于单测与报文对照。
 */

const {
  KLINE,
  LIMITS,
  MARKET_NAME,
  getPrice,
  getVolume,
  getDatetime,
  getTime,
  decodeGbk,
  formatQuoteTime,
  ProtocolError,
  hex,
} = require("./protocol");

/**
 * 握手包（2026-11-25 从本机通达信 V7.73 客户端经本地中转抓包得到，随后在 6 台服务器实测通过）。
 *
 * 关键变化：新版客户端不再发旧版的 setup1(0x0c021893…)，而是先发一个 12 字节的 hello：
 *   `0c 00 00 00 00 00 02 00 02 00 15 00`（cmd=0x0015，请求服务器版本）
 * 服务器回 427 字节（"Linux64  V6.755" 等）。**服务器据此把连接切换为 v6 模式，
 * 之后旧的 K线(0x052d)/五档(0x02006320) 命令才会真正返回数据**；否则只回
 * "总数 800、零记录"的空包（即此前判断的“服务器拒绝旧命令”）。
 *
 * hello + setup2 已足够（实测）；再多发一条旧版 setup3(d5d0c9cc…) 反而会让 K线 重新变空，
 * 因此默认只发这两条；旧版三包保留为兼容兜底。
 */
const SETUP_PACKETS = Object.freeze([
  Buffer.from("0c0000000000020002001500", "hex"), // v6 hello（cmd 0x0015）
  Buffer.from("0c0218940001030003000d0002", "hex"), // setup2
]);

/** 旧版（pytdx 时代）三包握手，作为老服务器兜底 */
const LEGACY_SETUP_PACKETS = Object.freeze([
  Buffer.from("0c0218930001030003000d0001", "hex"),
  Buffer.from("0c0218940001030003000d0002", "hex"),
  Buffer.from(
    "0c031899000120002000db0fd5d0c9ccd6a4a8af0000008fc22540130000d500c9ccbdf0d7ea00000002",
    "hex"
  ),
]);

/** 交易日/证券代码合法性校验 */
function assertCode(code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new ProtocolError("BAD_ARGUMENT", `证券代码必须是 6 位数字字符串，收到: ${code}`);
  }
  return code;
}

function assertMarket(market) {
  if (!Number.isInteger(market) || market < 0 || market > 2) {
    throw new ProtocolError("BAD_ARGUMENT", `市场代码无效: ${market}（0=深 1=沪 2=北）`);
  }
  return market;
}

function assertRange(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ProtocolError("BAD_ARGUMENT", `${name} 必须为 [${min}, ${max}] 的整数，收到: ${value}`);
  }
  return value;
}

function command(name, build, parse) {
  return { name, build, parse };
}

/** 证券数量：验证连接与市场可用性的最轻量命令 */
const securityCount = (market) =>
  command(
    "security_count",
    () => {
      assertMarket(market);
      const pkg = Buffer.alloc(18);
      Buffer.from("0c0c186c0001080008004e04", "hex").copy(pkg, 0);
      pkg.writeUInt16LE(market, 12);
      Buffer.from("75c73301", "hex").copy(pkg, 14);
      return pkg;
    },
    (body) => {
      if (body.length < 2) throw new ProtocolError("BAD_BODY", `security_count 响应过短: ${hex(body)}`);
      return body.readUInt16LE(0);
    }
  );

/** 证券列表（每页最多 1000 条） */
const securityList = (market, start = 0) =>
  command(
    "security_list",
    () => {
      assertMarket(market);
      assertRange(start, 0, 0xffff, "start");
      const pkg = Buffer.alloc(18);
      Buffer.from("0c0118640101060006005004", "hex").copy(pkg, 0);
      pkg.writeUInt16LE(market, 12);
      pkg.writeUInt16LE(start, 14);
      pkg.writeUInt16LE(0, 16);
      return pkg;
    },
    (body) => {
      if (body.length < 2) throw new ProtocolError("BAD_BODY", `security_list 响应过短: ${hex(body)}`);
      const count = body.readUInt16LE(0);
      const records = [];
      let pos = 2;
      for (let i = 0; i < count; i += 1) {
        if (pos + 29 > body.length) {
          throw new ProtocolError("BAD_BODY", `security_list 第 ${i + 1} 条记录越界（共 ${count} 条）`);
        }
        const raw = body.subarray(pos, pos + 29);
        pos += 29;
        records.push({
          market,
          marketName: MARKET_NAME[market],
          code: raw.subarray(0, 6).toString("latin1").replace(/\0+$/, ""),
          volunit: raw.readUInt16LE(6),
          name: decodeGbk(raw.subarray(8, 16)).replace(/\0+$/, ""),
          decimalPoint: raw[20],
          preClose: Number(getVolume(raw, 21)[0].toFixed(3)),
          raw: hex(raw),
        });
      }
      return records;
    }
  );

/** 实时五档报价（单次最多 80 只） */
const securityQuotes = (stocks) =>
  command(
    "security_quotes",
    () => {
      if (!Array.isArray(stocks) || stocks.length === 0) {
        throw new ProtocolError("BAD_ARGUMENT", "security_quotes 至少需要 1 只证券");
      }
      if (stocks.length > LIMITS.QUOTE_BATCH) {
        throw new ProtocolError("BAD_ARGUMENT", `security_quotes 单次最多 ${LIMITS.QUOTE_BATCH} 只，收到 ${stocks.length}`);
      }
      const payloadLen = stocks.length * 7 + 12;
      const pkg = Buffer.alloc(22 + stocks.length * 7);
      pkg.writeUInt16LE(0x010c, 0);
      pkg.writeUInt32LE(0x02006320, 2);
      pkg.writeUInt16LE(payloadLen, 6);
      pkg.writeUInt16LE(payloadLen, 8);
      pkg.writeUInt32LE(0x0005053e, 10);
      pkg.writeUInt32LE(0, 14);
      pkg.writeUInt16LE(0, 18);
      pkg.writeUInt16LE(stocks.length, 20);
      stocks.forEach(([market, code], index) => {
        assertMarket(market);
        assertCode(code);
        const offset = 22 + index * 7;
        pkg.writeUInt8(market, offset);
        pkg.write(code, offset + 1, "latin1");
      });
      return pkg;
    },
    (body) => {
      if (body.length < 4) throw new ProtocolError("BAD_BODY", `security_quotes 响应过短: ${hex(body)}`);
      const count = body.readUInt16LE(2);
      const quotes = [];
      let pos = 4;
      for (let i = 0; i < count; i += 1) {
        const market = body[pos];
        const code = body.subarray(pos + 1, pos + 7).toString("latin1").replace(/\0+$/, "");
        pos += 7;
        const active1 = body.readUInt16LE(pos);
        pos += 2;
        let priceRaw;
        [priceRaw, pos] = getPrice(body, pos);
        let lastCloseDiff;
        [lastCloseDiff, pos] = getPrice(body, pos);
        let openDiff;
        [openDiff, pos] = getPrice(body, pos);
        let highDiff;
        [highDiff, pos] = getPrice(body, pos);
        let lowDiff;
        [lowDiff, pos] = getPrice(body, pos);
        let snapshotTime;
        [snapshotTime, pos] = getPrice(body, pos);
        let unknown1;
        [unknown1, pos] = getPrice(body, pos);
        let vol;
        [vol, pos] = getPrice(body, pos);
        let curVol;
        [curVol, pos] = getPrice(body, pos);
        let amount;
        [amount, pos] = getVolume(body, pos);
        let sVol;
        [sVol, pos] = getPrice(body, pos);
        let bVol;
        [bVol, pos] = getPrice(body, pos);
        let unknown2;
        [unknown2, pos] = getPrice(body, pos);
        let unknown3;
        [unknown3, pos] = getPrice(body, pos);

        const levels = [];
        for (let level = 1; level <= 5; level += 1) {
          let bidDiff;
          [bidDiff, pos] = getPrice(body, pos);
          let askDiff;
          [askDiff, pos] = getPrice(body, pos);
          let bidVol;
          [bidVol, pos] = getPrice(body, pos);
          let askVol;
          [askVol, pos] = getPrice(body, pos);
          levels.push({
            level,
            bid: (priceRaw + bidDiff) / 100,
            bidVol,
            ask: (priceRaw + askDiff) / 100,
            askVol,
          });
        }

        // 2026 版：此处是 2 字节定长（不是变长），解析为 H；
        // 若按变长读会少 1 字节，导致多只证券时后续记录整体错位。
        const unknown4 = body.readUInt16LE(pos);
        pos += 2;
        let unknown5;
        [unknown5, pos] = getPrice(body, pos);
        let unknown6;
        [unknown6, pos] = getPrice(body, pos);
        let unknown7;
        [unknown7, pos] = getPrice(body, pos);
        let unknown8;
        [unknown8, pos] = getPrice(body, pos);
        const riseSpeedRaw = body.readInt16LE(pos);
        const active2 = body.readUInt16LE(pos + 2);
        pos += 4;

        quotes.push({
          market,
          marketName: MARKET_NAME[market],
          code,
          price: priceRaw / 100,
          lastClose: (priceRaw + lastCloseDiff) / 100,
          open: (priceRaw + openDiff) / 100,
          high: (priceRaw + highDiff) / 100,
          low: (priceRaw + lowDiff) / 100,
          vol,
          curVol,
          amount,
          sVol,
          bVol,
          active1,
          active2,
          riseSpeed: riseSpeedRaw / 100,
          snapshotTime,
          quoteTime: formatQuoteTime(snapshotTime),
          levels,
          rawUnknown: { unknown1, unknown2, unknown3, unknown4, unknown5, unknown6, unknown7, unknown8 },
        });
      }
      return quotes;
    }
  );

/** K 线（股票） */
const securityBars = (category, market, code, start, count) =>
  barsCommand("security_bars", category, market, code, start, count, false);

/** K 线（指数，记录尾部多 4 字节涨跌家数） */
const indexBars = (category, market, code, start, count) =>
  barsCommand("index_bars", category, market, code, start, count, true);

function barsCommand(name, category, market, code, start, count, withBreadth) {
  return command(
    name,
    () => {
      assertMarket(market);
      assertCode(code);
      assertRange(category, 0, 11, "category");
      assertRange(start, 0, 0xffff, "start");
      assertRange(count, 1, LIMITS.KLINE_COUNT, "count");
      const pkg = Buffer.alloc(38);
      pkg.writeUInt16LE(0x010c, 0);
      pkg.writeUInt32LE(0x01016408, 2);
      pkg.writeUInt16LE(0x001c, 6);
      pkg.writeUInt16LE(0x001c, 8);
      pkg.writeUInt16LE(0x052d, 10);
      pkg.writeUInt16LE(market, 12);
      pkg.write(code, 14, "latin1");
      pkg.writeUInt16LE(category, 20);
      pkg.writeUInt16LE(1, 22);
      pkg.writeUInt16LE(start, 24);
      pkg.writeUInt16LE(count, 26);
      pkg.writeUInt32LE(0, 28);
      pkg.writeUInt32LE(0, 32);
      pkg.writeUInt16LE(0, 36);
      return pkg;
    },
    (body) => {
      if (body.length < 2) throw new ProtocolError("BAD_BODY", `${name} 响应过短: ${hex(body)}`);
      const total = body.readUInt16LE(0);
      // 2026 年现网服务器对旧命令字会返回“仅 2 字节总数、无记录”的空包，明确提示而不是静默返回 []
      if (total > 0 && body.length <= 2) {
        const error = new ProtocolError(
          "EMPTY_BARS",
          `${name} 服务器声明 ${total} 条 K 线但未返回任何记录（body=${hex(body)}）。` +
            "这是 2026 年现网服务器对旧版 K 线命令的返回，需更新协议（见 market/README.md 的“已知限制”）"
        );
        error.total = total;
        throw error;
      }
      const bars = [];
      let pos = 2;
      let base = 0;
      for (let i = 0; i < total; i += 1) {
        const dt = getDatetime(category, body, pos);
        pos = dt.pos;
        let openDiff;
        [openDiff, pos] = getPrice(body, pos);
        let closeDiff;
        [closeDiff, pos] = getPrice(body, pos);
        let highDiff;
        [highDiff, pos] = getPrice(body, pos);
        let lowDiff;
        [lowDiff, pos] = getPrice(body, pos);
        let vol;
        [vol, pos] = getVolume(body, pos);
        let amount;
        [amount, pos] = getVolume(body, pos);
        let upCount = null;
        let downCount = null;
        if (withBreadth) {
          if (pos + 4 > body.length) throw new ProtocolError("BAD_BODY", `${name} 第 ${i + 1} 条缺涨跌家数`);
          upCount = body.readUInt16LE(pos);
          downCount = body.readUInt16LE(pos + 2);
          pos += 4;
        }
        const openAbs = base + openDiff;
        const closeAbs = openAbs + closeDiff;
        const highAbs = openAbs + highDiff;
        const lowAbs = openAbs + lowDiff;
        base = closeAbs;
        bars.push({
          date: `${dt.year}-${String(dt.month).padStart(2, "0")}-${String(dt.day).padStart(2, "0")}`,
          year: dt.year,
          month: dt.month,
          day: dt.day,
          hour: dt.hour,
          minute: dt.minute,
          open: openAbs / 1000,
          close: closeAbs / 1000,
          high: highAbs / 1000,
          low: lowAbs / 1000,
          vol,
          amount,
          upCount,
          downCount,
        });
      }
      return bars;
    }
  );
}

/** 今日分时 */
const minuteTime = (market, code) =>
  command(
    "minute_time",
    () => {
      assertMarket(market);
      assertCode(code);
      const pkg = Buffer.alloc(24);
      Buffer.from("0c1b080001010e000e001d05", "hex").copy(pkg, 0);
      pkg.writeUInt16LE(market, 12);
      pkg.write(code, 14, "latin1");
      pkg.writeUInt32LE(0, 20);
      return pkg;
    },
    (body) => parseMinuteBody(body, 4, "minute_time", { detectCode: true })
  );

/** 历史某日分时 */
const historyMinuteTime = (market, code, date) =>
  command(
    "history_minute_time",
    () => {
      assertMarket(market);
      assertCode(code);
      assertRange(date, 19900101, 29991231, "date");
      const pkg = Buffer.alloc(24);
      Buffer.from("0c01300001010d000d00b40f", "hex").copy(pkg, 0);
      pkg.writeUInt32LE(date, 12);
      pkg.writeUInt8(market, 16);
      pkg.write(code, 17, "latin1");
      return pkg;
    },
    (body) => parseMinuteBody(body, 6, "history_minute_time")
  );

function parseMinuteBody(body, skip, name, options = {}) {
  if (body.length < skip) throw new ProtocolError("BAD_BODY", `${name} 响应过短: ${hex(body)}`);
  // 2026 年现网 minute_time 改版：count(2) + 3 字节 + 6 位 ASCII 代码 + 新编码数据。
  // 旧解析会读出垃圾价格，这里显式识别并交给上层回退到 history_minute_time。
  if (options.detectCode && body.length >= 11 && /^\d{6}$/.test(body.subarray(5, 11).toString("latin1"))) {
    const error = new ProtocolError(
      "MINUTE_FORMAT_CHANGED",
      `${name} 返回了新格式（body 头部含证券代码 ${body.subarray(5, 11).toString("latin1")}），` +
        "旧版分时解析不可用；请回退到 history_minute_time（传当日日期）"
    );
    throw error;
  }
  const count = body.readUInt16LE(0);
  const points = [];
  let pos = skip;
  let lastPrice = 0;
  for (let i = 0; i < count; i += 1) {
    let priceDiff;
    [priceDiff, pos] = getPrice(body, pos);
    let unknown;
    [unknown, pos] = getPrice(body, pos);
    let vol;
    [vol, pos] = getPrice(body, pos);
    lastPrice += priceDiff;
    points.push({ price: lastPrice / 100, vol, unknown, index: i });
  }
  return points;
}

/**
 * 板块文件元数据（block_zs.dat / block_gn.dat / block_fg.dat / block.dat）。
 * 返回 { size, hash }，hash 为服务器端文件 MD5。
 */
const blockInfoMeta = (filename) =>
  command(
    "block_info_meta",
    () => {
      const name = String(filename || "");
      if (!name || name.length > 40) throw new ProtocolError("BAD_ARGUMENT", `板块文件名非法: ${name}`);
      const pkg = Buffer.alloc(12 + 40);
      Buffer.from("0c39186900012a002a00c502", "hex").copy(pkg, 0);
      pkg.write(name, 12, "latin1");
      return pkg;
    },
    (body) => {
      if (body.length < 38) throw new ProtocolError("BAD_BODY", `block_info_meta 响应过短: ${hex(body)}`);
      return {
        size: body.readUInt32LE(0),
        hash: body.subarray(5, 37).toString("ascii").replace(/\0+$/, ""),
      };
    }
  );

/** 板块文件分片下载（单次最多 30000 字节），返回原始二进制分片 */
const blockInfo = (filename, start, length) =>
  command(
    "block_info",
    () => {
      const name = String(filename || "");
      if (!name || name.length > 100) throw new ProtocolError("BAD_ARGUMENT", `板块文件名非法: ${name}`);
      const pkg = Buffer.alloc(12 + 8 + 100);
      Buffer.from("0c37186a00016e006e00b906", "hex").copy(pkg, 0);
      pkg.writeUInt32LE(start, 12);
      pkg.writeUInt32LE(length, 16);
      pkg.write(name, 20, "latin1");
      return pkg;
    },
    (body) => (body.length <= 4 ? Buffer.alloc(0) : body.subarray(4))
  );

/**
 * 除权除息历史（category=1 为分红送转；11/12 缩股；13/14 行权）。
 * 返回字段：date/year/month/day/category/fenhong(每股)/peigujia(配股价)/songzhuangu(每股送转)/peigu(每股配股)
 */
const xdxrInfo = (market, code) =>
  command(
    "xdxr_info",
    () => {
      assertMarket(market);
      assertCode(code);
      const pkg = Buffer.alloc(21);
      Buffer.from("0c1f187600010b000b000f000100", "hex").copy(pkg, 0);
      pkg.writeUInt8(market, 14);
      pkg.write(code, 15, "latin1");
      return pkg;
    },
    (body) => {
      if (body.length < 11) throw new ProtocolError("BAD_BODY", `xdxr_info 响应过短: ${hex(body)}`);
      const count = body.readUInt16LE(9);
      const records = [];
      let pos = 11;
      for (let i = 0; i < count; i += 1) {
        if (pos + 8 > body.length) break;
        const recMarket = body[pos];
        const recCode = body.subarray(pos + 1, pos + 7).toString("latin1").replace(/\0+$/, "");
        pos += 8; // market+code+1 字节未知
        const dt = getDatetime(9, body, pos);
        pos = dt.pos;
        const category = body[pos];
        pos += 1;
        if (pos + 16 > body.length) break;
        const chunk = body.subarray(pos, pos + 16);
        pos += 16;
        const record = {
          market: recMarket,
          code: recCode,
          date: `${dt.year}-${String(dt.month).padStart(2, "0")}-${String(dt.day).padStart(2, "0")}`,
          dateRaw: `${dt.year}${String(dt.month).padStart(2, "0")}${String(dt.day).padStart(2, "0")}`,
          category,
        };
        if (category === 1) {
          record.fenhong = chunk.readFloatLE(0) / 10;      // 每股现金分红（元）
          record.peigujia = chunk.readFloatLE(4);          // 配股价（元/股）
          record.songzhuangu = chunk.readFloatLE(8) / 10;  // 每股送转（股）
          record.peigu = chunk.readFloatLE(12) / 10;       // 每股配股（股）
        }
        records.push(record);
      }
      return records;
    }
  );

/** 当日逐笔成交 */
const transaction = (market, code, start = 0, count = 800) =>
  command(
    "transaction",
    () => {
      assertMarket(market);
      assertCode(code);
      assertRange(start, 0, 0xffff, "start");
      assertRange(count, 1, 2000, "count");
      const pkg = Buffer.alloc(24);
      Buffer.from("0c17080101010e000e00c50f", "hex").copy(pkg, 0);
      pkg.writeUInt16LE(market, 12);
      pkg.write(code, 14, "latin1");
      pkg.writeUInt16LE(start, 20);
      pkg.writeUInt16LE(count, 22);
      return pkg;
    },
    (body) => parseTransactionBody(body, 2, true, "transaction")
  );

/** 历史某日逐笔成交 */
const historyTransaction = (market, code, date, start = 0, count = 800) =>
  command(
    "history_transaction",
    () => {
      assertMarket(market);
      assertCode(code);
      assertRange(date, 19900101, 29991231, "date");
      const pkg = Buffer.alloc(28);
      Buffer.from("0c013001000112001200b50f", "hex").copy(pkg, 0);
      pkg.writeUInt32LE(date, 12);
      pkg.writeUInt8(market, 16);
      pkg.write(code, 17, "latin1");
      pkg.writeUInt16LE(start, 23);
      pkg.writeUInt16LE(count, 25);
      return pkg;
    },
    (body) => parseTransactionBody(body, 6, false, "history_transaction")
  );

function parseTransactionBody(body, skip, withOrderCount, name) {
  if (body.length < skip) throw new ProtocolError("BAD_BODY", `${name} 响应过短: ${hex(body)}`);
  const count = body.readUInt16LE(0);
  const records = [];
  let pos = skip;
  let lastPrice = 0;
  for (let i = 0; i < count; i += 1) {
    const time = getTime(body, pos);
    pos = time.pos;
    let priceDiff;
    [priceDiff, pos] = getPrice(body, pos);
    let vol;
    [vol, pos] = getPrice(body, pos);
    let numOrders = null;
    if (withOrderCount) {
      [numOrders, pos] = getPrice(body, pos);
    }
    let buyOrSell;
    [buyOrSell, pos] = getPrice(body, pos);
    let unknownLast;
    [unknownLast, pos] = getPrice(body, pos);
    lastPrice += priceDiff;
    records.push({
      time: `${String(time.hour).padStart(2, "0")}:${String(time.minute).padStart(2, "0")}`,
      price: lastPrice / 100,
      vol,
      numOrders,
      buyOrSell,
      unknownLast,
    });
  }
  return records;
}

module.exports = {
  SETUP_PACKETS,
  LEGACY_SETUP_PACKETS,
  securityCount,
  securityList,
  securityQuotes,
  securityBars,
  indexBars,
  minuteTime,
  historyMinuteTime,
  xdxrInfo,
  blockInfoMeta,
  blockInfo,
  transaction,
  historyTransaction,
};
