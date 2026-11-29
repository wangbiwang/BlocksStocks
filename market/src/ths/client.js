"use strict";
/**
 * 同花顺(THS) TCP 客户端（连接层 + 帧层）。
 *
 * 当前能力：
 * - 连接候选端点（App 通道 mobi2.hexin.cn:9528 / 私有 DNS bootstrap / 隧道配置 / 自定义）；
 * - 按 24 字节头组帧收发（见 protocol.js 的字段表）；
 * - rawExchange：发送任意业务帧并返回响应帧，供后续逆向业务命令；
 * - probeEndpoint：单端点 DNS/TCP 可达性。
 *
 * 尚未实现（见 README「已知限制」）：登录鉴权与行情业务命令。
 * 原因：PC 客户端行情为私有 DNS + protobuf + HDP 私有传输，无公开资料与开源实现。
 */

const net = require("node:net");
const { TcpConnection, TcpError } = require("../transport/tcp-connection");
const { FrameReader, buildPacket, parseHeader, HEADER_SIZE } = require("./protocol");
const { discoverThs } = require("./discovery");
const { resolveThsEndpoints } = require("./doh");

class ThsClient {
  /**
   * @param {object} options
   * @param {string} [options.host]
   * @param {number} [options.port]
   * @param {number} [options.connectTimeout]
   * @param {number} [options.responseTimeout]
   */
  constructor(options = {}) {
    this.host = options.host || null;
    this.port = options.port || null;
    this.connectTimeout = options.connectTimeout ?? 8000;
    this.responseTimeout = options.responseTimeout ?? 8000;
    this.connection = null;
    this.reader = new FrameReader();
    this.stats = { framesSent: 0, framesReceived: 0 };
  }

  get connected() {
    return Boolean(this.connection && this.connection.connected);
  }

  async connect(target = {}) {
    const host = target.host || this.host;
    const port = target.port || this.port;
    if (!host || !port) {
      throw new TcpError("BAD_ARGUMENT", "缺少同花顺端点 host:port（可先运行 node market/scripts/probe.js 查看可用候选）");
    }
    this.host = host;
    this.port = port;
    this.connection = new TcpConnection({ host, port, connectTimeout: this.connectTimeout, readTimeout: this.responseTimeout });
    await this.connection.connect();
    this.reader = new FrameReader();
    return this;
  }

  async close() {
    if (this.connection) {
      this.connection.close();
      this.connection = null;
    }
  }

  /** 发送一个业务包（24 字节头 + 负载） */
  async sendPacket(header, data, text = Buffer.alloc(0), options = {}) {
    if (!this.connected) await this.connect();
    const packet = buildPacket(header, data, text, options);
    await this.connection.write(packet);
    this.stats.framesSent += 1;
    return packet;
  }

  /**
   * 读取一帧：24 字节头 + dataLength + textLength。
   * @param {{timeout?:number, padded?:boolean}} [options]
   */
  async readFrame(options = {}) {
    const timeout = options.timeout || this.responseTimeout;
    const headerBytes = await this.connection.read(HEADER_SIZE, timeout);
    const header = parseHeader(headerBytes);
    const dataLength = Math.max(0, header.dataLength);
    const textLength = Math.max(0, header.textLength);
    const data = dataLength ? await this.connection.read(dataLength, timeout) : Buffer.alloc(0);
    const text = textLength ? await this.connection.read(textLength, timeout) : Buffer.alloc(0);
    if (options.padded) {
      const consumed = HEADER_SIZE + dataLength + textLength;
      const padding = (8 - (consumed % 8)) % 8;
      if (padding) await this.connection.read(padding, timeout).catch(() => Buffer.alloc(0));
    }
    this.stats.framesReceived += 1;
    return { header, data, text };
  }

  /**
   * 发送任意负载并把能读到的响应字节全部收下（业务命令未知时最实用的排障入口）。
   * @param {{id:number,type?:number,frameId?:number,pageId?:number}} header
   * @param {Buffer|string} [data]
   * @param {{timeout?:number,text?:Buffer|string,encoding?:BufferEncoding}} [options]
   */
  async rawExchange(header, data = Buffer.alloc(0), options = {}) {
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, options.encoding || "utf8");
    const textBuf = options.text ? (Buffer.isBuffer(options.text) ? options.text : Buffer.from(options.text, options.encoding || "utf8")) : Buffer.alloc(0);
    const packet = await this.sendPacket(header, dataBuf, textBuf);
    const timeout = options.timeout || this.responseTimeout;
    const chunks = [];
    const deadline = Date.now() + timeout;
    try {
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const size = this.reader.pending >= HEADER_SIZE ? Math.min(this.reader.pending, 4096) : HEADER_SIZE;
        const chunk = await this.connection.read(size, Math.min(remaining, 400));
        chunks.push(chunk);
        const frames = this.reader.push(chunk);
        if (frames.length) {
          const collected = frames.map((frame) => ({
            header: frame.header,
            data: frame.data.toString("hex"),
            text: frame.text.toString("utf8"),
          }));
          return {
            endpoint: `${this.host}:${this.port}`,
            request: packet.toString("hex"),
            frames: collected,
            response: Buffer.concat(chunks).toString("hex"),
          };
        }
      }
    } catch {
      /* 读超时/对端关闭：结束收集 */
    }
    const response = Buffer.concat(chunks);
    return {
      endpoint: `${this.host}:${this.port}`,
      request: packet.toString("hex"),
      frames: [],
      response: response.toString("hex"),
      note: response.length ? "收到字节但未能切出完整帧（头部长度/负载口径未知，需进一步逆向）" : "未收到任何字节",
    };
  }
}

/** DNS/TCP 可达性探测 */
function probeEndpoint(host, port, timeout = 5000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const startedAt = Date.now();
    const finish = (result) => {
      try {
        socket.destroy();
      } catch {
        /* 忽略 */
      }
      resolve({ host, port, ms: Date.now() - startedAt, ...result });
    };
    socket.setTimeout(timeout);
    socket.once("connect", () => finish({ reachable: true }));
    socket.once("timeout", () => finish({ reachable: false, error: "TIMEOUT" }));
    socket.once("error", (error) => finish({ reachable: false, error: error.code || error.message }));
    socket.connect(port, host);
  });
}

/** 一次完整的同花顺侧体检：安装发现 + 端点可达性 + 私有 DoH 解析 + hq 地址连通性 */
async function probeThs(options = {}) {
  const discovery = discoverThs();
  const endpoints = discovery.endpoints.slice(0, options.maxEndpoints ?? 8);
  const probes = [];
  for (const endpoint of endpoints) {
    const result = await probeEndpoint(endpoint.host, endpoint.port, options.timeout ?? 3000);
    probes.push({ ...endpoint, ...result });
  }

  // 私有 DoH：能解析出 hq.ths123.com，但这些地址通常对常见端口不可达
  let dohResults = [];
  let hqProbes = [];
  try {
    dohResults = await resolveThsEndpoints({ installDir: discovery.installDir, timeout: options.dohTimeout ?? 4000 });
    const hq = dohResults.find((item) => item.name === "hq.ths123.com" && Array.isArray(item.answers) && item.answers.length);
    if (hq) {
      hqProbes = await Promise.all(
        hq.answers.slice(0, 3).map(async (ip) => ({ ip, ...(await probeEndpoint(ip, 443, options.hqTimeout ?? 2000)) }))
      );
    }
  } catch {
    /* DoH 不可用时不阻塞整体体检 */
  }

  const reachable = probes.filter((item) => item.reachable);
  const hqReachable = hqProbes.filter((item) => item.reachable);
  let conclusion;
  if (hqReachable.length) {
    conclusion = `hq.ths123.com 有 ${hqReachable.length} 个 IP:443 可达，可继续用 ThsClient.rawExchange 逆向业务命令。`;
  } else if (hqProbes.length) {
    conclusion =
      `私有 DoH 能解析 hq.ths123.com（${hqProbes.length} 个 IP），但这些地址对 443 均不可达（${hqProbes[0].error}）；` +
      "PC 行情数据面本次未打通，立即可用的同花顺数据请走 thsHttp（d.10jqka.com.cn）。";
  } else if (reachable.length) {
    conclusion = `发现 ${reachable.length} 个可达端点；可用 ThsClient.rawExchange 逐步逆向业务命令。`;
  } else {
    conclusion = "未发现可达端点，请改用 thsHttp 或通达信。";
  }

  return {
    ...discovery,
    probes,
    doh: dohResults,
    hqProbes,
    conclusion,
  };
}

module.exports = { ThsClient, probeEndpoint, probeThs };