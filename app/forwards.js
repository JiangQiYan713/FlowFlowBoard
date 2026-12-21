'use strict';
/*
 * 端口转发管理。规则本身保存在路由器里；分组、创建和修改时间路由器不支持，由面板保存在 data/forwards.json。
 * 规则格式：{ name, proto: 'tcp'|'udp'|'both', from, to, ip, port }，port 为 null 表示端口段（内外端口相同）。
 */
const fs = require('fs');
const net = require('net');
const path = require('path');

const KEEP_GONE = 30 * 86400e3;
const KEEP_BACKUPS = 100;

const idOf = (r) => `${r.proto}-${r.from}`;
const same = (a, b) => ['name', 'proto', 'from', 'to', 'ip', 'port'].every((k) => a[k] === b[k]);
const sharesProto = (a, b) => a.proto === b.proto || a.proto === 'both' || b.proto === 'both';
const overlaps = (a, b) => a.from <= b.to && b.from <= a.to;
const describe = (r) => `${r.name || '未命名'}（${{ tcp: 'TCP', udp: 'UDP', both: 'TCP+UDP' }[r.proto]} ${r.from}${r.to > r.from ? '-' + r.to : ''} → ${r.ip}${r.port ? ':' + r.port : ''}）`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Forwards {
  constructor(cfg, collector, log) {
    Object.assign(this, { collector, driver: collector.driver, log });
    this.file = path.join(cfg.dataDir, 'forwards.json');
    this.backupFile = path.join(cfg.dataDir, 'forwards-backup.jsonl');
    this.records = null;
    this.retryMs = 2000;
    this.queue = Promise.resolve();
    try { this.records = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* 首次运行 */ }
  }

  // 所有读写排队执行，避免在“删旧建新”的中途读到不完整的列表
  lock(job) {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.records, null, 1));
  }

  // 读取路由器规则，并与本地记录对照，发现在别处新建或修改的规则
  async read(now = Date.now()) {
    if (this.collector.state !== 'ok') throw new Error('路由器未连接，暂时无法管理端口转发');
    const result = await this.driver.forwards();
    if (!result) throw new Error('当前路由器不支持管理端口转发');
    const first = !this.records;
    if (first) this.records = {};
    const before = JSON.stringify(this.records);
    const seen = new Set();
    for (const rule of result.list) {
      const id = idOf(rule);
      seen.add(id);
      const old = this.records[id];
      if (!old) {
        // 第一次读取时已经存在的规则，无从得知创建时间
        this.records[id] = { group: '', created: first ? null : now, updated: first ? null : now, rule };
      } else {
        if (old.gone || !same(old.rule, rule)) old.updated = now;
        delete old.gone;
        old.rule = rule;
      }
    }
    for (const [id, r] of Object.entries(this.records)) {
      if (seen.has(id)) continue;
      // 保留一段时间，在小米后台删除重建后仍能找回分组和创建时间
      if (!r.gone) r.gone = now;
      else if (now - r.gone > KEEP_GONE) delete this.records[id];
    }
    if (first || JSON.stringify(this.records) !== before) this.save();
    return result;
  }

  view({ list, dmz }) {
    return {
      dmz,
      list: list.map((rule) => {
        const id = idOf(rule);
        const { group, created, updated } = this.records[id];
        return { id, ...rule, group, created, updated };
      }),
    };
  }

  list() {
    return this.lock(async () => this.view(await this.read()));
  }

  parse(input) {
    const text = (v) => String(v ?? '').trim();
    const port = (v, label) => {
      const n = /^\d{1,5}$/.test(v) ? Number(v) : 0;
      if (n < 1 || n > 65535) throw new Error(`${label}必须是 1-65535 的数字`);
      return n;
    };
    const name = text(input.name);
    if (!name || name.length > 30) throw new Error('请填写名称，最多 30 个字');
    const group = text(input.group);
    if (group.length > 20) throw new Error('分组名最多 20 个字');
    const proto = text(input.proto);
    if (!['tcp', 'udp', 'both'].includes(proto)) throw new Error('请选择协议');
    const parts = text(input.external).split(/\s*[-–~]\s*/);
    if (parts.length > 2) throw new Error('外部端口请填写单个端口（8080）或端口段（8000-8010）');
    const from = port(parts[0], '外部端口');
    const to = parts.length === 2 ? port(parts[1], '外部端口') : from;
    if (to < from) throw new Error('端口段的结束端口不能小于起始端口');
    const inner = to > from ? null : text(input.port) ? port(text(input.port), '内部端口') : from;
    const ip = text(input.ip);
    if (!net.isIPv4(ip)) throw new Error('请输入正确的内部 IP，例如 192.168.31.50');
    const router = this.driver.host;
    if (net.isIPv4(router)) {
      const prefix = router.slice(0, router.lastIndexOf('.') + 1);
      if (!ip.startsWith(prefix)) throw new Error(`内部 IP 必须以 ${prefix} 开头`);
      if (ip === router) throw new Error('内部 IP 不能是路由器自己的地址');
    }
    return { rule: { name, proto, from, to, ip, port: inner }, group };
  }

  backup(action, list) {
    let lines = [];
    try { lines = fs.readFileSync(this.backupFile, 'utf8').split('\n').filter(Boolean); } catch { /* 还没有备份 */ }
    lines.push(JSON.stringify({ time: new Date().toISOString(), action, rules: list }));
    fs.writeFileSync(this.backupFile, lines.slice(-KEEP_BACKUPS).join('\n') + '\n');
  }

  find(list, id) {
    const rule = list.find((r) => idOf(r) === id);
    if (!rule) throw new Error('这条规则已不存在，可能在别处被删除，请刷新');
    return rule;
  }

  // id 为空表示新建
  put(id, input) {
    return this.lock(async () => {
      const { rule, group } = this.parse(input);
      const { list } = await this.read();
      const old = id ? this.find(list, id) : null;
      const created = old ? this.records[id].created : Date.now();
      const changed = !old || !same(old, rule);
      if (changed) {
        const clash = list.find((r) => r !== old && sharesProto(r, rule) && overlaps(r, rule));
        if (clash) throw new Error(`外部端口与已有规则冲突：${describe(clash)}`);
        this.backup(old ? 'edit' : 'add', list);
        if (old) await this.replace(old, rule);
        else await this.driver.addForward(rule);
        await this.driver.applyForwards();
      }
      const result = await this.read();
      const saved = result.list.find((r) => idOf(r) === idOf(rule));
      if (!saved || saved.ip !== rule.ip || saved.port !== rule.port || saved.to !== rule.to) {
        throw new Error('路由器没有保存这条规则，请刷新后检查');
      }
      const record = this.records[idOf(rule)];
      const regrouped = record.group !== group;
      record.group = group;
      record.created = created;
      if (changed || regrouped) record.updated = Date.now();
      if (old && idOf(old) !== idOf(rule)) delete this.records[id];
      this.save();
      if (changed) this.log(`端口转发：已${old ? '修改' : '新建'} ${describe(rule)}`);
      return this.view(result);
    });
  }

  // 路由器没有修改接口，只能删旧建新；新规则建不上时把旧规则加回去
  async replace(old, rule) {
    if (!overlaps(old, rule)) {
      await this.driver.addForward(rule);
      await this.driver.removeForward(old);
      return;
    }
    await this.driver.removeForward(old);
    try {
      await this.driver.addForward(rule);
    } catch (e) {
      for (let i = 0; ; i++) {
        try {
          await this.driver.addForward(old);
          break;
        } catch (again) {
          if (i === 4) {
            this.log(`[ERROR] 端口转发修改失败，原规则也没能恢复，请手动重建：${describe(old)}`);
            throw new Error(`修改失败（${e.message}），原规则也没能恢复，请手动重建：${describe(old)}`);
          }
          // 可能是登录刚好过期，等采集器重新登录
          await sleep(this.retryMs);
        }
      }
      await this.driver.applyForwards();
      throw new Error(`修改失败，已恢复原规则：${e.message}`);
    }
  }

  remove(id) {
    return this.lock(async () => {
      const { list } = await this.read();
      const rule = this.find(list, id);
      this.backup('delete', list);
      await this.driver.removeForward(rule);
      await this.driver.applyForwards();
      const result = await this.read();
      if (result.list.some((r) => idOf(r) === id)) throw new Error('路由器没有删除这条规则，请刷新后检查');
      delete this.records[id];
      this.save();
      this.log(`端口转发：已删除 ${describe(rule)}`);
      return this.view(result);
    });
  }
}

module.exports = { Forwards };
