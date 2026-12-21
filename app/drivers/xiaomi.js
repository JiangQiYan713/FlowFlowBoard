'use strict';
// 小米路由器（MiWiFi 原厂固件）驱动。接口无官方文档，字段来自社区整理。
const crypto = require('crypto');
const http = require('http');
const { AuthError } = require('./errors');

const DEFAULT_KEY = 'a2ffa5c9be07488bbb04a3a47d3c5f6a';
const DEVICE_LIST_EVERY = 5;
const LINKS = { 0: '有线', 1: '2.4G', 2: '5G', 3: '访客' };

// 端口转发接口：BE 系列等新固件在 xqsystem 下，旧固件在 xqnetwork 下，参数相同
const FORWARD_APIS = ['xqsystem', 'xqnetwork'];
const PROTOS = { 1: 'tcp', 2: 'udp', 3: 'both' };
const PROTO_IDS = { tcp: 1, udp: 2, both: 3 };

const hash = (algo, text) => crypto.createHash(algo).update(text).digest('hex');

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

class XiaomiDriver {
  constructor(config) {
    this.label = '小米路由器';
    const [host, port] = config.host.replace(/^https?:\/\//, '').replace(/\/.*$/, '').split(':');
    this.host = host;
    this.port = Number(port) || 80;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
    this.clientId = crypto.randomBytes(6).toString('hex').match(/../g).join(':');
    this.token = null;
    this.forwardApi = null;
    this.tick = 0;
    this.list = [];
    this.meters = new Map();
  }

  request(path, form) {
    return new Promise((resolve, reject) => {
      const body = form ? new URLSearchParams(form).toString() : null;
      const req = http.request({
        host: this.host,
        port: this.port,
        path: `/cgi-bin/luci${path}`,
        method: body ? 'POST' : 'GET',
        agent: this.agent,
        headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {},
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
        });
      });
      const timer = setTimeout(() => req.destroy(new Error('路由器响应超时')), 8000);
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`无法连接路由器 ${this.host}（${e.code || e.message}）`));
      });
      req.end(body);
    });
  }

  async json(path, form) {
    const { status, text } = await this.request(path, form);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      if (status === 401 || status === 403) throw new AuthError('路由器登录已过期');
      throw Object.assign(new Error(`路由器返回了无法识别的内容（HTTP ${status}），请确认 router.host 是小米路由器地址`), { status });
    }
    return data;
  }

  async createCredential(password) {
    const { text } = await this.request('/web');
    const found = /\bkey\s*:\s*['"]([0-9a-f]{32})['"]/i.exec(text);
    const key = found ? found[1] : DEFAULT_KEY;
    return { key, sha1: hash('sha1', password + key), sha256: hash('sha256', password + key) };
  }

  matches(credential, password) {
    const given = Buffer.from(hash('sha256', password + credential.key));
    const saved = Buffer.from(String(credential.sha256));
    return given.length === saved.length && crypto.timingSafeEqual(given, saved);
  }

  async login(credential) {
    let mode = null;
    try {
      const info = await this.json('/api/xqsystem/init_info');
      if (info.newEncryptMode !== undefined) mode = Number(info.newEncryptMode) === 1 ? 'sha256' : 'sha1';
    } catch (e) {
      if (/无法连接|超时/.test(e.message)) throw e;
    }
    // 固件没有说明加密方式时，先按旧版再按新版各试一次
    const modes = mode ? [mode] : ['sha1', 'sha256'];
    let last;
    for (const algo of modes) {
      const nonce = `0_${this.clientId}_${Math.floor(Date.now() / 1000)}_${crypto.randomInt(10000)}`;
      last = await this.json('/api/xqsystem/login', {
        username: 'admin', logtype: '2', nonce, password: hash(algo, nonce + credential[algo]),
      });
      if (Number(last.code) === 0 && last.token) {
        this.token = last.token;
        this.tick = 0;
        return;
      }
    }
    if (Number(last.code) === 401) throw new AuthError('路由器拒绝了管理密码');
    throw new Error(`路由器登录失败（code ${last.code}${last.msg ? '，' + last.msg : ''}）`);
  }

  async api(path, form) {
    if (!this.token) throw new AuthError('尚未登录路由器');
    const data = await this.json(`/;stok=${this.token}/api/${path}`, form).catch((e) => {
      // 已经登录成功，说明地址没错，是这款固件没有该接口
      if (e.status === 404) throw Object.assign(new Error(`路由器固件没有接口 ${path.split('?')[0]}（HTTP 404）`), { status: 404 });
      throw e;
    });
    const code = Number(data.code);
    if (code === 401) {
      this.token = null;
      throw new AuthError('路由器登录已过期');
    }
    if (code !== 0) throw new Error(data.msg ? `路由器提示：${data.msg}（code ${data.code}）` : `路由器接口 ${path} 返回错误（code ${data.code}）`);
    return data;
  }

  /*
   * 优先使用路由器给出的实时速率。部分固件的速率字段恒为 0 但累计字节会增长，
   * 对从未出现过非零速率的条目，改用累计字节的差值计算。
   */
  rate(id, field, speed, total, now) {
    const key = `${id}/${field}`;
    const m = this.meters.get(key) || { seen: false, total: null, at: 0, rate: null };
    this.meters.set(key, m);
    if (speed > 0) m.seen = true;
    if (total !== null) {
      if (m.total === null || total < m.total) {
        m.rate = null;
        m.at = now;
      } else if (now > m.at) {
        m.rate = (total - m.total) / ((now - m.at) / 1000);
        m.at = now;
      }
      m.total = total;
    }
    if (m.seen || !m.rate) return speed;
    return m.rate;
  }

  async sample() {
    const status = await this.api('misystem/status');
    const now = Date.now();
    const traffic = new Map((Array.isArray(status.dev) ? status.dev : [])
      .filter((d) => d && d.mac).map((d) => [String(d.mac).toUpperCase(), d]));

    // 设备列表响应较大，平时隔几次取一次；流量表与列表对不上时才每次都取
    const known = new Set(this.list.map((d) => d.mac));
    const mismatch = this.list.some((d) => !traffic.has(d.mac)) || [...traffic.keys()].some((mac) => !known.has(mac));
    if (this.tick++ % DEVICE_LIST_EVERY === 0 || mismatch) {
      const data = await this.api('misystem/devicelist?mlo=1');
      this.list = (Array.isArray(data.list) ? data.list : [])
        .filter((d) => d && d.mac && Number(d.online) === 1)
        .map((d) => ({ ...d, mac: String(d.mac).toUpperCase() }));
    }

    const devices = this.list.map((d) => {
      const t = traffic.get(d.mac) || d.statistics || {};
      const ips = Array.isArray(d.ip) ? d.ip : [];
      const ip = ips.find((i) => Number(i.active) === 1) || ips[0];
      return {
        mac: d.mac,
        name: String(d.name || d.oname || t.devname || d.mac),
        ip: ip ? String(ip.ip || '') : '',
        link: Number(d.isap) > 0 ? '子路由' : (LINKS[d.type] || '其他'),
        down: this.rate(d.mac, 'd', num(t.downspeed), num(t.download), now),
        up: this.rate(d.mac, 'u', num(t.upspeed), num(t.upload), now),
      };
    });

    let wan = null;
    if (status.wan && num(status.wan.downspeed) !== null) {
      wan = {
        down: this.rate('wan', 'd', num(status.wan.downspeed), num(status.wan.download), now),
        up: this.rate('wan', 'u', num(status.wan.upspeed), num(status.wan.upload), now),
      };
    }
    return { wan, devices };
  }

  async bindings() {
    const { list } = await this.api('xqnetwork/macbind_info');
    return (Array.isArray(list) ? list : []).filter((b) => b && b.mac).map((b) => ({
      mac: String(b.mac).toUpperCase(),
      ip: String((Array.isArray(b.ip) ? (b.ip[0] || {}).ip : b.ip) || ''),
    }));
  }

  async bind({ mac, ip, name }) {
    await this.api('xqnetwork/mac_bind', { data: JSON.stringify([{ mac, ip, name }]) });
  }

  async unbind(mac) {
    await this.api('xqnetwork/mac_unbind', { mac });
  }

  async forwards() {
    let data;
    for (const base of this.forwardApi ? [this.forwardApi] : FORWARD_APIS) {
      try {
        data = await this.api(`${base}/portforward?ftype=0`);
        this.forwardApi = base;
        break;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }
    if (!data) throw new Error('这款路由器固件没有端口转发接口');
    const list = [];
    for (const f of Array.isArray(data.list) ? data.list : []) {
      const range = f.srcport && typeof f.srcport === 'object';
      const from = Number(range ? f.srcport.f : f.srcport);
      const to = Number(range ? f.srcport.t : f.srcport);
      if (!(from > 0 && to >= from)) continue;
      list.push({ name: String(f.name || ''), proto: PROTOS[f.proto] || 'tcp', from, to, ip: String(f.destip || ''), port: range ? null : Number(f.destport) || from });
    }
    return { list, dmz: Number(data.status) === 2 };
  }

  async addForward(r) {
    const common = { name: r.name, proto: PROTO_IDS[r.proto], ip: r.ip };
    if (r.port === null) await this.api(`${this.forwardApi}/add_range_redirect`, { ...common, fport: r.from, tport: r.to });
    else await this.api(`${this.forwardApi}/add_redirect`, { ...common, sport: r.from, dport: r.port });
  }

  async removeForward(r) {
    // 固件在端口为 0 或缺失时会删除全部规则，必须先确认端口有效
    if (!Number.isInteger(r.from) || r.from < 1 || !PROTO_IDS[r.proto]) throw new Error('规则端口无效，已取消删除');
    await this.api(`${this.forwardApi}/delete_redirect`, { port: r.from, proto: PROTO_IDS[r.proto] });
  }

  async applyForwards() {
    try {
      await this.api(`${this.forwardApi}/redirect_apply`);
    } catch (e) {
      // 新固件在增删时已自动生效，没有这个接口也不影响
      if (e.status !== 404) throw e;
    }
  }

  async diagnostics() {
    return {
      status: await this.api('misystem/status'),
      devicelist: await this.api('misystem/devicelist?mlo=1'),
      macbind: await this.api('xqnetwork/macbind_info').catch((e) => e.message),
      portforward: await this.api(`${this.forwardApi || FORWARD_APIS[0]}/portforward?ftype=0`).catch((e) => e.message),
    };
  }
}

module.exports = XiaomiDriver;
