'use strict';
// 流量历史：最近一小时保留原始采样，更早的按分钟平均并写入 data/history/日期.jsonl
const fs = require('fs');
const path = require('path');

const MINUTE = 60e3;
const RANGES = {
  '5m': { span: 5 * MINUTE, step: 0, gap: 20e3 },
  '1h': { span: 60 * MINUTE, step: 10e3, gap: 150e3 },
  '24h': { span: 1440 * MINUTE, step: 2 * MINUTE, gap: 7 * MINUTE },
  '7d': { span: 7 * 1440 * MINUTE, step: 10 * MINUTE, gap: 31 * MINUTE },
};

function dayKey(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 对多个点求平均；null（取不到数据）不参与
function average(points) {
  const sums = new Map();
  const add = (id, pair) => {
    if (!pair) return;
    const s = sums.get(id) || [0, 0, 0, 0];
    for (const i of [0, 1]) {
      if (pair[i] !== null && pair[i] !== undefined) { s[i] += pair[i]; s[i + 2]++; }
    }
    sums.set(id, s);
  };
  for (const p of points) {
    add('', p.w);
    for (const mac in p.d) add(mac, p.d[mac]);
  }
  const result = { w: null, d: {} };
  for (const [id, s] of sums) {
    const pair = [s[2] ? Math.round(s[0] / s[2]) : null, s[3] ? Math.round(s[1] / s[3]) : null];
    if (id === '') result.w = pair; else result.d[id] = pair;
  }
  return result;
}

class Store {
  constructor(cfg, now = Date.now()) {
    this.keepMs = cfg.keepDays * 1440 * MINUTE;
    this.sampleSeconds = cfg.sampleSeconds;
    this.dir = path.join(cfg.dataDir, 'history');
    this.namesFile = path.join(cfg.dataDir, 'devices.json');
    fs.mkdirSync(this.dir, { recursive: true });
    this.raw = [];
    this.minutes = [];
    this.pending = [];
    this.devices = {};
    try { this.devices = JSON.parse(fs.readFileSync(this.namesFile, 'utf8')); } catch { /* 首次运行 */ }
    this.aliasFile = path.join(cfg.dataDir, 'aliases.json');
    this.aliases = {};
    try { this.aliases = JSON.parse(fs.readFileSync(this.aliasFile, 'utf8')); } catch { /* 还没有重命名过 */ }
    this.prune(now);
    for (const f of this.files()) {
      for (const line of fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const p = JSON.parse(line);
          if (p.t > now - this.keepMs && p.t <= now) this.minutes.push(p);
        } catch { /* 断电可能留下半行，跳过 */ }
      }
    }
    this.minutes.sort((a, b) => a.t - b.t);
  }

  // 本地重命名，不影响路由器里的名称；空名称表示恢复原名
  rename(mac, alias) {
    if (alias) this.aliases[mac] = alias; else delete this.aliases[mac];
    fs.writeFileSync(this.aliasFile, JSON.stringify(this.aliases, null, 2));
  }

  files() {
    return fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort();
  }

  prune(now) {
    const oldest = dayKey(now - this.keepMs);
    for (const f of this.files()) if (f.slice(0, 10) < oldest) fs.unlinkSync(path.join(this.dir, f));
    while (this.minutes.length && this.minutes[0].t < now - this.keepMs) this.minutes.shift();
    for (const mac in this.devices) if (this.devices[mac].last < now - this.keepMs) delete this.devices[mac];
  }

  add(sample, t = Date.now()) {
    const point = { t, w: sample.wan && [sample.wan.down, sample.wan.up], d: {} };
    for (const dev of sample.devices) {
      point.d[dev.mac] = [dev.down, dev.up];
      this.devices[dev.mac] = { name: dev.name, ip: dev.ip, link: dev.link, last: t };
    }
    if (this.pending.length && Math.floor(this.pending[0].t / MINUTE) !== Math.floor(t / MINUTE)) this.flush();
    this.pending.push(point);
    this.raw.push(point);
    while (this.raw[0].t < t - 60 * MINUTE) this.raw.shift();
  }

  flush() {
    if (!this.pending.length) return;
    const t = Math.floor(this.pending[0].t / MINUTE) * MINUTE;
    const point = { t, n: Math.min(60, this.pending.length * this.sampleSeconds), ...average(this.pending) };
    this.pending = [];
    this.minutes.push(point);
    fs.appendFileSync(path.join(this.dir, `${dayKey(t)}.jsonl`), JSON.stringify(point) + '\n');
    fs.writeFileSync(this.namesFile, JSON.stringify(this.devices));
    this.prune(t);
  }

  history(range, now = Date.now()) {
    const { span, step, gap } = RANGES[range];
    const from = now - span;
    let points;
    if (range === '5m') {
      points = this.raw;
    } else {
      const live = range === '1h' ? this.raw : this.pending;
      // 用原始采样覆盖其所在的分钟，避免重复
      const liveFrom = live.length ? Math.floor(live[0].t / MINUTE) * MINUTE : Infinity;
      points = this.minutes.filter((p) => p.t < liveFrom).concat(live);
    }
    points = points.filter((p) => p.t >= from);
    if (step) {
      const buckets = new Map();
      for (const p of points) {
        const k = Math.floor(p.t / step) * step;
        if (buckets.has(k)) buckets.get(k).push(p); else buckets.set(k, [p]);
      }
      points = [...buckets].map(([t, list]) => ({ t: Math.max(t, from), ...average(list) }));
    }
    const macs = new Set(points.flatMap((p) => Object.keys(p.d)));
    const series = (get) => ({
      d: points.map((p) => get(p)?.[0] ?? null),
      u: points.map((p) => get(p)?.[1] ?? null),
    });
    const dev = {};
    for (const mac of macs) dev[mac] = { ...series((p) => p.d[mac]), info: this.devices[mac] || null };
    return { from, to: now, gap: Math.max(gap, this.sampleSeconds * 4000), t: points.map((p) => p.t), wan: series((p) => p.w), dev };
  }

  // 今日总流量（字节），由速率按时间累加得出，面板未运行的时段不包含在内
  today(now = Date.now()) {
    const key = dayKey(now);
    const sum = [0, 0];
    const add = (w, seconds) => { if (w) for (const i of [0, 1]) sum[i] += (w[i] || 0) * seconds; };
    for (let i = this.minutes.length - 1; i >= 0 && dayKey(this.minutes[i].t) === key; i--) add(this.minutes[i].w, this.minutes[i].n);
    for (const p of this.pending) if (dayKey(p.t) === key) add(p.w, this.sampleSeconds);
    return { down: Math.round(sum[0]), up: Math.round(sum[1]) };
  }
}

module.exports = { Store, RANGES };
