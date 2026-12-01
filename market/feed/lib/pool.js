"use strict";
const path = require("path");
const M = require(path.join(__dirname, "..", "..", "src"));
const { TdxClient, tdxServers } = M;

/** 多连接客户端池：分摊服务器、并发取数 */
class TdxPool {
  constructor(size = 8, options = {}) {
    this.size = size;
    this.clients = [];
    this.robin = 0;
    this.options = options;
  }
  async connect() {
    const hosts = tdxServers.localHosts();
    for (let i = 0; i < this.size; i += 1) {
      const rotated = hosts.slice(i % hosts.length).concat(hosts.slice(0, i % hosts.length));
      const client = new TdxClient(Object.assign({ requestTimeout: 15000, hosts: rotated }, this.options));
      await client.connect();
      this.clients.push(client);
    }
    return this;
  }
  next() {
    const c = this.clients[this.robin % this.clients.length];
    this.robin += 1;
    return c;
  }
  /** 并发跑任务数组：handler(client, item) */
  async run(items, handler, concurrency = this.size) {
    const results = new Array(items.length);
    let idx = 0;
    const worker = async () => {
      while (idx < items.length) {
        const my = idx++;
        const client = this.next();
        try { results[my] = await handler(client, items[my], my); }
        catch (e) { results[my] = { __error: e && e.message ? e.message : String(e) }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return results;
  }
  async close() {
    await Promise.all(this.clients.map((c) => c.close().catch(() => {})));
  }
}
module.exports = { TdxPool };

