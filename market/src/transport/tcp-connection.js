"use strict";
/**
 * 通用 TCP 请求-响应连接（按帧读取）。
 *
 * 这一层只关心：建立连接、写完一帧、读满一帧、超时、统计、关闭。
 * 具体协议（帧头、压缩、命令字）由上层 codec 提供，见 src/tdx/。
 */

const net = require("node:net");

class TcpError extends Error {
  /**
   * @param {string} code 错误码，便于上层区分是否值得重试
   * @param {string} message
   * @param {Record<string, unknown>} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "TcpError";
    this.code = code;
    Object.assign(this, extra);
  }
}

const RETRYABLE = new Set(["CONNECT_TIMEOUT", "CONNECT_ERROR", "READ_TIMEOUT", "SOCKET_CLOSED", "WRITE_ERROR"]);

/** 判断错误是否值得重连重试 */
function isRetryable(error) {
  return Boolean(error && RETRYABLE.has(error.code));
}

class TcpConnection {
  /**
   * @param {object} options
   * @param {string} options.host
   * @param {number} options.port
   * @param {number} [options.connectTimeout] 连接超时（毫秒）
   * @param {number} [options.readTimeout] 单帧读取超时（毫秒）
   */
  constructor({ host, port, connectTimeout = 8000, readTimeout = 8000 }) {
    this.host = host;
    this.port = port;
    this.connectTimeout = connectTimeout;
    this.readTimeout = readTimeout;

    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.closed = true;
    this.failure = null;

    this.stats = {
      connectedAt: null,
      requests: 0,
      bytesSent: 0,
      bytesReceived: 0,
      lastRequestAt: null,
      lastResponseAt: null,
    };
  }

  get connected() {
    return Boolean(this.socket) && !this.closed;
  }

  /** 建立 TCP 连接（不含协议握手，握手由协议层负责） */
  connect() {
    if (this.connected) return Promise.resolve(this);
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new TcpError("CONNECT_TIMEOUT", `连接 ${this.host}:${this.port} 超时（${this.connectTimeout}ms）`));
      }, this.connectTimeout);

      socket.setNoDelay(true);
      socket.once("connect", () => {
        clearTimeout(timer);
        this.attach(socket);
        resolve(this);
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(new TcpError("CONNECT_ERROR", `连接 ${this.host}:${this.port} 失败: ${error.message}`, { cause: error }));
      });
      socket.connect(this.port, this.host);
    });
  }

  attach(socket) {
    this.socket = socket;
    this.closed = false;
    this.failure = null;
    this.buffer = Buffer.alloc(0);
    this.stats.connectedAt = Date.now();

    socket.on("data", (chunk) => {
      this.stats.bytesReceived += chunk.length;
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.pump();
    });
    socket.on("error", (error) => this.fail(new TcpError("SOCKET_CLOSED", `连接异常: ${error.message}`, { cause: error })));
    socket.on("close", () => this.fail(new TcpError("SOCKET_CLOSED", "连接已被对端关闭")));
    socket.on("end", () => this.fail(new TcpError("SOCKET_CLOSED", "连接已被对端结束")));
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  pump() {
    while (this.waiters.length > 0 && this.buffer.length >= this.waiters[0].size) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      const chunk = this.buffer.subarray(0, waiter.size);
      this.buffer = this.buffer.subarray(waiter.size);
      waiter.resolve(Buffer.from(chunk));
    }
  }

  /**
   * 精确读取 n 字节。
   * @param {number} size
   * @param {number} [timeout]
   */
  read(size, timeout = this.readTimeout) {
    if (size <= 0) return Promise.resolve(Buffer.alloc(0));
    if (this.failure) return Promise.reject(this.failure);
    if (!this.connected) return Promise.reject(new TcpError("SOCKET_CLOSED", "连接尚未建立或已关闭"));

    return new Promise((resolve, reject) => {
      const waiter = { size, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(new TcpError("READ_TIMEOUT", `读取 ${size} 字节超时（${timeout}ms），已缓冲 ${this.buffer.length} 字节`));
      }, timeout);
      this.waiters.push(waiter);
      this.pump();
    });
  }

  write(data) {
    if (!this.connected) return Promise.reject(new TcpError("SOCKET_CLOSED", "连接尚未建立或已关闭"));
    return new Promise((resolve, reject) => {
      this.socket.write(data, (error) => {
        if (error) {
          reject(new TcpError("WRITE_ERROR", `发送失败: ${error.message}`, { cause: error }));
          return;
        }
        this.stats.bytesSent += data.length;
        this.stats.requests += 1;
        this.stats.lastRequestAt = Date.now();
        resolve();
      });
    });
  }

  close() {
    this.closed = true;
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        /* 忽略关闭错误 */
      }
      this.socket = null;
    }
    this.fail(new TcpError("SOCKET_CLOSED", "连接已关闭"));
    this.buffer = Buffer.alloc(0);
  }
}

module.exports = { TcpConnection, TcpError, isRetryable };
