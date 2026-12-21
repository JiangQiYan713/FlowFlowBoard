'use strict';
/*
 * 贝锐蒲公英 R300A 驱动：接口已预留，尚未实现。
 *
 * 换上 R300A 后，按 drivers/index.js 的约定补全下面的方法即可，其他代码不用改。
 * 目前没有查到 R300A 本地后台接口的公开文档，需要在真机上确认：
 *   1. 本地后台的地址和登录方式
 *   2. 本地后台是否提供各终端的流量（部分蒲公英型号的“流量统计”需要先手动启用）
 *   3. 如果只有累计流量而没有实时速率，在 sample() 里用两次累计值的差除以间隔时间
 */
const NOT_READY = '贝锐蒲公英 R300A 驱动尚未实现，请先在 config.json 中使用 "driver": "xiaomi"';

class OrayDriver {
  constructor(config) {
    this.label = '贝锐蒲公英 R300A';
    this.host = config.host;
  }
  async createCredential() { throw new Error(NOT_READY); }
  matches() { return false; }
  async login() { throw new Error(NOT_READY); }
  async sample() { throw new Error(NOT_READY); }
  async bindings() { return null; }
  async bind() { throw new Error(NOT_READY); }
  async unbind() { throw new Error(NOT_READY); }
  async forwards() { return null; }
  async addForward() { throw new Error(NOT_READY); }
  async removeForward() { throw new Error(NOT_READY); }
  async applyForwards() { throw new Error(NOT_READY); }
  async diagnostics() { throw new Error(NOT_READY); }
}

module.exports = OrayDriver;
