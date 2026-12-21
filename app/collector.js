'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');
const { AuthError } = require('./drivers/errors');

const MAX_BACKOFF = 30e3;
const BINDINGS_EVERY = 5 * 60e3;

class Collector {
  constructor(cfg, driver, store, log) {
    Object.assign(this, { driver, store, log });
    this.interval = cfg.sampleSeconds * 1000;
    this.file = path.join(cfg.dataDir, 'credential.json');
    this.driverName = cfg.router.driver;
    this.credential = null;
    // setup：还没有密码；connecting；ok；offline：连不上；rejected：密码被拒绝，等待用户重新输入
    this.state = 'setup';
    this.message = '';
    this.latest = null;
    this.bindings = null;
    this.bindingsAt = 0;
    this.failures = 0;
    this.timer = null;
    this.run = 0;
    this.onPasswordChange = () => {};
    this.onSlowTick = async () => {};
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (saved.driver === this.driverName) {
        this.credential = saved.credential;
        this.state = 'connecting';
      }
    } catch { /* 首次运行 */ }
  }

  setState(state, message = '') {
    if (state !== this.state || message !== this.message) this.log(`路由器状态：${LABELS[state]}${message ? ' - ' + message : ''}`);
    this.state = state;
    this.message = message;
  }

  // 校验面板登录密码。已有可用凭据时只在本地比对，避免试错触发路由器的登录锁定
  async authenticate(password) {
    if (this.credential && this.state !== 'rejected') return this.driver.matches(this.credential, password);
    return this.setPassword(password);
  }

  // 用路由器验证密码，通过后保存并开始采集；不通过时保留原有凭据
  async setPassword(password) {
    const credential = await this.driver.createCredential(password);
    try {
      await this.driver.login(credential);
    } catch (e) {
      if (e instanceof AuthError) return false;
      throw e;
    }
    const changed = this.credential && !this.driver.matches(this.credential, password);
    this.credential = credential;
    fs.writeFileSync(this.file, JSON.stringify({ driver: this.driverName, credential }), { mode: 0o600 });
    if (changed) this.onPasswordChange();
    this.start(true);
    return true;
  }

  async readBindings() {
    const list = await this.driver.bindings();
    this.bindings = list && Object.fromEntries(list.map((b) => [b.mac, b.ip]));
    return this.bindings;
  }

  // 修改路由器的静态 DHCP；ip 为空表示解除绑定。完成后重新读取，确认路由器确实已保存
  async setBinding(mac, ip) {
    if (this.state !== 'ok') throw new Error('路由器未连接，暂时无法修改');
    const current = await this.readBindings();
    if (!current) throw new Error('当前路由器不支持修改静态 DHCP');
    if (ip) {
      this.checkAddress(mac, ip, current);
      if (current[mac] !== ip) await this.driver.bind({ mac, ip, name: this.store.devices[mac].name });
    } else if (current[mac]) {
      await this.driver.unbind(mac);
    }
    const saved = (await this.readBindings())[mac] || '';
    if (saved !== ip) throw new Error(`路由器没有保存这项修改，当前绑定：${saved || '无'}`);
    this.log(`静态 DHCP：${mac} ${ip ? `已绑定 ${ip}` : '已解除绑定'}`);
  }

  checkAddress(mac, ip, current) {
    if (!net.isIPv4(ip)) throw new Error('请输入正确的 IP 地址，例如 192.168.31.50');
    const router = this.driver.host;
    const last = Number(ip.split('.')[3]);
    if (net.isIPv4(router)) {
      const prefix = router.slice(0, router.lastIndexOf('.') + 1);
      if (!ip.startsWith(prefix)) throw new Error(`IP 必须以 ${prefix} 开头`);
      if (ip === router) throw new Error('这个 IP 是路由器自己的地址');
    }
    if (last === 0 || last === 255) throw new Error('IP 的最后一段必须是 1-254');
    const nameOf = (m) => this.store.aliases[m] || (this.store.devices[m] || {}).name || m;
    const bound = Object.keys(current).find((m) => m !== mac && current[m] === ip);
    if (bound) throw new Error(`这个 IP 已绑定给 ${nameOf(bound)}`);
    const user = this.latest.devices.find((d) => d.mac !== mac && d.ip === ip);
    if (user) throw new Error(`这个 IP 正被 ${nameOf(user.mac)} 使用`);
  }

  start(loggedIn = false) {
    clearTimeout(this.timer);
    if (!this.credential) return;
    this.setState('connecting');
    this.failures = 0;
    this.loop(++this.run, loggedIn);
  }

  stop() {
    this.run++;
    clearTimeout(this.timer);
  }

  async loop(run, loggedIn) {
    const began = Date.now();
    let ready = loggedIn;
    try {
      if (!ready) await this.driver.login(this.credential);
      ready = true;
      const sample = await this.driver.sample();
      if (run !== this.run) return;
      // 路由器不提供总速率（例如中继模式）时，用各设备之和代替
      if (!sample.wan) {
        const sum = (k) => sample.devices.reduce((n, d) => n + (d[k] || 0), 0);
        sample.wan = { down: sum('down'), up: sum('up') };
        sample.wanIsSum = true;
      }
      this.latest = { t: Date.now(), ...sample };
      this.store.add(sample, this.latest.t);
      this.failures = 0;
      this.setState('ok');
      if (Date.now() - this.bindingsAt > BINDINGS_EVERY) {
        this.bindingsAt = Date.now();
        // 读不到绑定信息不影响流量采集
        await this.readBindings().catch((e) => this.log(`读取静态 DHCP 失败：${e.message}`));
        await this.onSlowTick();
        if (run !== this.run) return;
      }
    } catch (e) {
      if (run !== this.run) return;
      this.failures++;
      if (e instanceof AuthError && !ready) {
        // 不自动重试，避免反复输错被路由器锁定
        this.setState('rejected', '管理密码已失效，请重新登录面板');
        return;
      }
      if (!(e instanceof AuthError)) this.setState('offline', e.message);
      ready = false;
    }
    const wait = this.failures > 1
      ? Math.min(MAX_BACKOFF, this.interval * 2 ** (this.failures - 1))
      : Math.max(500, this.interval - (Date.now() - began));
    this.timer = setTimeout(() => this.loop(run, ready), wait);
  }
}

const LABELS = { setup: '等待输入密码', connecting: '正在连接', ok: '已连接', offline: '连接中断', rejected: '密码被拒绝' };

module.exports = { Collector };
