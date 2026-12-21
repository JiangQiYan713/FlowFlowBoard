'use strict';
const fs = require('fs');
const path = require('path');
const { AuthError } = require('./drivers/errors');

const MAX_BACKOFF = 30e3;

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
    this.failures = 0;
    this.timer = null;
    this.run = 0;
    this.onPasswordChange = () => {};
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
