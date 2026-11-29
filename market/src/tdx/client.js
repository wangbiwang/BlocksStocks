"use strict";
/**
 * 通达信行情客户端：TCP 连接 → 三包握手 → 命令收发。
 *
 * 特性：
 * - 多服务器候选，连接失败/超时自动切换；
 * - 命令串行化（同一连接内不并发写，避免响应帧错位）；
 * - 可重试错误自动重连重试（只读命令天然幂等）；
 * - 可选心跳保活；
 * - `sendRaw` 支持发送任意报文，为后续逆向新命令保留出口。
 */

const { TcpConnection, TcpError, isRetryable } = require("../transport/tcp-connection");
const { RESPONSE_HEADER_SIZE, parseFrameHeader, decompressBody, hex } = require("./protocol");
const commands = require("./commands");
const { resolveTdxHosts } = require("./servers");

const noop = () => {};

class TdxClient {
  /**
   * @param {object} [options]
   * @param {Array<string|{host:string,port?:number}>} [options.hosts] 候选服务器，默认自动发现
   * @param {number} [options.port] 默认 7709
   * @param {number} [options.connectTimeout]
   * @param {number} [options.requestTimeout]
   * @param {number} [options.maxAttempts] 单条命令最多尝试次数（含首次）
   * @param {{info:Function,warn:Function,debug:Function}} [options.logger]
   */
  constructor(options = {}) {
    const hosts = options.hosts && options.hosts.length ? options.hosts : resolveTdxHosts();
    this.hosts = hosts.map((item) => (typeof item === "string" ? { host: item, port: options.port || 7709 } : { port: options.port || 7709, ...item }));
    this.connectTimeout = options.connectTimeout ?? 8000;
    this.requestTimeout = options.requestTimeout ?? 8000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.logger = options.logger || { info: noop, warn: noop, debug: noop };

    this.connection = null;
    this.hostIndex = 0;
    this.current = null;
    this.queue = Promise.resolve();
    this.heartbeatTimer = null;
    this.stats = { executed: 0, retries: 0, failures: 0 };
  }

  get host() {
    return this.current ? `${this.current.host}:${this.current.port}` : null;
  }

  get connected() {
    return Boolean(this.connection && this.connection.connected);
  }

  /** 建立连接并完成三包握手；失败时顺序尝试下一台服务器 */
  async connect() {
    if (this.connected) return this;
    let lastError = null;
    for (let attempt = 0; attempt < this.hosts.length; attempt += 1) {
      const target = this.hosts[(this.hostIndex + attempt) % this.hosts.length];
      const connection = new TcpConnection({
        host: target.host,
        port: target.port,
        connectTimeout: this.connectTimeout,
        readTimeout: this.requestTimeout,
      });
      try {
        await connection.connect();
        await this.handshake(connection);
        this.connection = connection;
        this.current = target;
        this.hostIndex = (this.hostIndex + attempt) % this.hosts.length;
        this.logger.info(`[tdx] 已连接 ${target.host}:${target.port}（握手完成）`);
        return this;
      } catch (error) {
        lastError = error;
        connection.close();
        this.logger.warn(`[tdx] 连接 ${target.host}:${target.port} 失败: ${error.message}`);
      }
    }
    throw new TcpError("ALL_HOSTS_FAILED", `所有通达信服务器均连接失败，共 ${this.hosts.length} 台；最后一个错误: ${lastError ? lastError.message : "未知"}`);
  }

  /**
   * 协议握手：优先新版（v6 hello + setup2），失败再用旧版三包。
   * 新版握手是 2026 年抓包得到的关键修复——没有它，K线/五档只会返回空包。
   */
  async handshake(connection) {
    const run = async (packets) => {
      for (const packet of packets) {
        await connection.write(packet);
        const header = parseFrameHeader(await connection.read(RESPONSE_HEADER_SIZE));
        const rawBody = await connection.read(header.zipsize);
        decompressBody(header, rawBody);
      }
    };
    try {
      await run(commands.SETUP_PACKETS);
      this.handshakeMode = "v6";
    } catch (error) {
      this.logger.warn(`[tdx] 新版握手失败（${error.message}），回退旧版三包握手`);
      await run(commands.LEGACY_SETUP_PACKETS);
      this.handshakeMode = "legacy";
    }
  }

  /** 关闭连接并停止心跳 */
  async close() {
    this.stopHeartbeat();
    if (this.connection) {
      this.connection.close();
      this.connection = null;
    }
    this.current = null;
  }

  /** 串行执行入队函数 */
  enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * 执行一条命令（自动连接、自动重试）。
   * @param {{name:string, build:()=>Buffer, parse:(body:Buffer)=>any}} command
   * @param {{attempts?:number}} [options]
   */
  execute(command, options = {}) {
    const attempts = options.attempts ?? this.maxAttempts;
    return this.enqueue(async () => {
      let lastError = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          const result = await this.executeOnce(command);
          this.stats.executed += 1;
          return result;
        } catch (error) {
          lastError = error;
          const retryable = error instanceof TcpError && isRetryable(error);
          if (!retryable || attempt === attempts) break;
          this.stats.retries += 1;
          this.logger.warn(`[tdx] ${command.name} 第 ${attempt} 次失败（${error.message}），重连重试`);
          await this.close();
        }
      }
      this.stats.failures += 1;
      throw lastError;
    });
  }

  async executeOnce(command) {
    if (!this.connected) await this.connect();
    const request = command.build();
    const connection = this.connection;
    try {
      await connection.write(request);
      const header = parseFrameHeader(await connection.read(RESPONSE_HEADER_SIZE));
      const rawBody = await connection.read(header.zipsize);
      const body = decompressBody(header, rawBody);
      return command.parse(body);
    } catch (error) {
      // 连接级错误交给上层重连；协议级错误直接抛出，换服务器也没用
      if (error instanceof TcpError) {
        connection.close();
        this.connection = null;
      }
      throw error;
    }
  }

  /** 原始收发（不解析、不自动重试），返回请求与响应帧的完整十六进制；逆向新命令时使用 */
  async rawExchange(packet) {
    const request = Buffer.isBuffer(packet) ? packet : Buffer.from(String(packet).replace(/\s+/g, ""), "hex");
    return this.enqueue(async () => {
      if (!this.connected) await this.connect();
      const connection = this.connection;
      await connection.write(request);
      const headerBytes = await connection.read(RESPONSE_HEADER_SIZE);
      const header = parseFrameHeader(headerBytes);
      const rawBody = await connection.read(header.zipsize);
      const body = (() => {
        try {
          return decompressBody(header, rawBody);
        } catch {
          return Buffer.alloc(0);
        }
      })();
      return {
        request: hex(request),
        header: { ...header, zipsize: header.zipsize, unzipsize: header.unzipsize },
        rawBody: hex(rawBody),
        body: hex(body),
        bodyLength: body.length,
      };
    });
  }

  /** 每 intervalMs 发一次最轻量的 security_count 保活 */
  startHeartbeat(intervalMs = 60000) {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.execute(commands.securityCount(0), { attempts: 1 }).catch((error) => {
        this.logger.warn(`[tdx] 心跳失败: ${error.message}`);
      });
    }, intervalMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
    return this;
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // ------------------------------------------------------------------ //
  // 业务便捷方法
  // ------------------------------------------------------------------ //

  getSecurityCount(market) {
    return this.execute(commands.securityCount(market));
  }

  getSecurityList(market, start = 0) {
    return this.execute(commands.securityList(market, start));
  }

  /** 分页抓取全部证券列表（每页 1000 条，最多 maxPages 页） */
  async getAllSecurities(market, options = {}) {
    const pageSize = options.pageSize ?? 1000;
    const maxPages = options.maxPages ?? 40;
    const all = [];
    for (let page = 0; page < maxPages; page += 1) {
      const batch = await this.getSecurityList(market, page * pageSize);
      all.push(...batch);
      if (batch.length < pageSize) break;
    }
    return all;
  }

  /**
   * 按代码查找证券（沪市列表按代码降序，目标可能在第 20+ 页，故分页查找）。
   * @param {number} market
   * @param {string} code
   * @param {{maxPages?:number}} [options]
   */
  async findSecurity(market, code, options = {}) {
    const maxPages = options.maxPages ?? 40;
    for (let page = 0; page < maxPages; page += 1) {
      const list = await this.getSecurityList(market, page * 1000);
      const hit = list.find((item) => item.code === code);
      if (hit) return hit;
      if (list.length < 1000) return null;
    }
    return null;
  }

  getSecurityQuotes(stocks) {
    return this.execute(commands.securityQuotes(stocks));
  }

  getSecurityBars(category, market, code, start = 0, count = 800) {
    return this.execute(commands.securityBars(category, market, code, start, count));
  }

  getIndexBars(category, market, code, start = 0, count = 800) {
    return this.execute(commands.indexBars(category, market, code, start, count));
  }

  /** 板块文件元数据（size + 服务器端 MD5） */
  getBlockFileMeta(filename) {
    return this.execute(commands.blockInfoMeta(filename));
  }

  /** 下载板块文件（自动分片，单次 30000 字节上限） */
  async downloadBlockFile(filename, options = {}) {
    const meta = await this.getBlockFileMeta(filename);
    const chunkSize = Math.min(options.chunkSize ?? 30000, 30000);
    const chunks = [];
    for (let start = 0; start < meta.size; start += chunkSize) {
      const want = Math.min(chunkSize, meta.size - start);
      const piece = await this.execute(commands.blockInfo(filename, start, want));
      if (!piece.length) break;
      chunks.push(piece);
    }
    return { meta, buffer: Buffer.concat(chunks) };
  }

  /** 下载并解析板块文件 → [{name,count,codes,...}] */
  async getBlockList(filename) {
    const { meta, buffer } = await this.downloadBlockFile(filename);
    const blocks = require("./block").parseBlockDat(buffer, filename);
    return { meta, bufferSize: buffer.length, blocks };
  }

  /** 除权除息历史（用于前复权计算） */
  getXdXrInfo(market, code) {
    return this.execute(commands.xdxrInfo(market, code));
  }

  /**
   * 今日分时。2026 年现网 minute_time 命令已改版（返回新格式），
   * 因此失败时自动回退到 history_minute_time + 当日日期，保证上层拿到同一形态的数据。
   * @param {number} market
   * @param {string} code
   * @param {{date?:number|string, noFallback?:boolean}} [options]
   */
  async getMinuteTimeData(market, code, options = {}) {
    try {
      return await this.execute(commands.minuteTime(market, code));
    } catch (error) {
      if (options.noFallback || (error && error.code !== "MINUTE_FORMAT_CHANGED")) throw error;
      const date = Number(String(options.date || this.todayDate()).replace(/[^0-9]/g, ""));
      this.logger.warn(`[tdx] minute_time 返回新格式，回退 history_minute_time(date=${date})`);
      return this.getHistoryMinuteTimeData(market, code, date);
    }
  }

  /** 本机当日日期 YYYYMMDD（用于分时回退） */
  todayDate() {
    const now = new Date();
    return Number(
      `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`
    );
  }

  getHistoryMinuteTimeData(market, code, date) {
    return this.execute(commands.historyMinuteTime(market, code, date));
  }

  getTransactionData(market, code, start = 0, count = 800) {
    return this.execute(commands.transaction(market, code, start, count));
  }

  getHistoryTransactionData(market, code, date, start = 0, count = 800) {
    return this.execute(commands.historyTransaction(market, code, date, start, count));
  }

  /**
   * 能力探测：逐条命令打一次，返回可用性矩阵。
   * 供 scripts/probe.js 与后续取数任务做前置检查。
   */
  async probe() {
    const capability = [];
    const step = async (name, fn) => {
      const startedAt = Date.now();
      try {
        const value = await fn();
        capability.push({ name, ok: true, ms: Date.now() - startedAt, size: Array.isArray(value) ? value.length : typeof value === "number" ? value : 1 });
      } catch (error) {
        capability.push({ name, ok: false, ms: Date.now() - startedAt, error: error.message, code: error.code });
      }
    };
    await step("security_count(SZ)", () => this.getSecurityCount(0));
    await step("security_list(SZ,0)", () => this.getSecurityList(0, 0));
    await step("security_quotes(000001)", async () => {
      const quotes = await this.getSecurityQuotes([[0, "000001"]]);
      if (quotes.length === 0) {
        const error = new Error("服务器返回 0 条报价（2026 年现网服务器对匿名客户端不返回行情快照）");
        error.code = "EMPTY_QUOTES";
        throw error;
      }
      return quotes;
    });
    await step("security_bars(DAY,000001)", () => this.getSecurityBars(9, 0, "000001", 0, 10));
    await step("minute_time(000001)", () => this.getMinuteTimeData(0, "000001"));
    await step("history_minute_time(000001)", () => this.getHistoryMinuteTimeData(0, "000001", 20261124));
    await step("transaction(000001)", () => this.getTransactionData(0, "000001", 0, 10));
    return { host: this.host, capability, stats: this.stats };
  }
}

module.exports = { TdxClient };