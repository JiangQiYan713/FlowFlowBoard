'use strict';
/*
 * 从 GitHub Releases 更新。只替换 app/、runtime/、package.json 和 README.md；
 * config.json、data/ 不动，start.bat 正在被 cmd 逐行读取，也不能在运行中替换。
 * 逐个文件用重命名替换：Windows 不允许覆盖正在运行的 node.exe，但允许重命名。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readZip } = require('./zip');

const ROOT = path.resolve(__dirname, '..');
const UPDATE_DIR = path.join(process.env.FFB_DATA || path.join(ROOT, 'data'), 'update');
const API = process.env.FFB_UPDATE_API || 'https://api.github.com/repos/JiangQiYan713/FlowFlowBoard/releases/latest';
const RESTART_CODE = 75;
const STALL_MS = 30e3;
const MANAGED = /^(app\/|runtime\/|package\.json$|README\.md$)/;

const journalFile = (dir) => path.join(dir, 'journal.json');
const readJournal = (dir) => { try { return JSON.parse(fs.readFileSync(journalFile(dir), 'utf8')); } catch { return null; } };

function newer(a, b) {
  const parse = (v) => v.replace(/^v/, '').split('.').map(Number);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

function walk(root, dir) {
  if (!fs.existsSync(path.join(root, dir))) return [];
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(root, `${dir}/${e.name}`) : [`${dir}/${e.name}`]));
}

function move(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
}

// 旧的 node.exe 在完全重启前仍被占用，删不掉就留到下次
function clean(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* 占用中 */ }
}

function apply(files, dir, root = ROOT) {
  clean(dir);
  const work = path.join(dir, String(Date.now()));
  const changes = [];
  for (const [name, data] of files) {
    const target = path.join(root, name);
    const exists = fs.existsSync(target);
    if (exists && fs.readFileSync(target).equals(data)) continue;
    const staged = path.join(work, 'new', name);
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.writeFileSync(staged, data);
    changes.push({ name, exists, add: true });
  }
  for (const name of walk(root, 'app')) if (!files.has(name)) changes.push({ name, exists: true, add: false });
  // 先写日志再替换，任何一步中断都能恢复
  fs.writeFileSync(journalFile(dir), JSON.stringify({ work, root, applying: true, changes }));
  try {
    for (const c of changes) {
      if (c.exists) move(path.join(root, c.name), path.join(work, 'old', c.name));
      if (c.add) move(path.join(work, 'new', c.name), path.join(root, c.name));
    }
  } catch (e) {
    rollback(dir);
    throw new Error(`替换文件失败，已恢复原状：${e.message}`);
  }
  fs.writeFileSync(journalFile(dir), JSON.stringify({ work, root, applying: false, changes }));
}

function rollback(dir) {
  const journal = readJournal(dir);
  if (!journal) throw new Error('找不到更新记录');
  const { work, root, changes } = journal;
  for (const c of [...changes].reverse()) {
    const target = path.join(root, c.name);
    const old = path.join(work, 'old', c.name);
    if (c.exists ? fs.existsSync(old) : !fs.existsSync(path.join(work, 'new', c.name))) {
      if (fs.existsSync(target)) move(target, path.join(work, 'failed', c.name));
      if (c.exists) move(old, target);
    }
  }
  fs.unlinkSync(journalFile(dir));
}

function finish(dir) {
  // 先删日志：之后即使清理不完整，也不会被误当成中断的更新
  fs.rmSync(journalFile(dir), { force: true });
  clean(dir);
}

const interrupted = (dir) => !!readJournal(dir);

class Updater {
  constructor(cfg, version, log) {
    Object.assign(this, { version, log, mirror: cfg.updateMirror, busy: false });
  }

  async request(url, onData) {
    const abort = new AbortController();
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => abort.abort(), STALL_MS); };
    alive();
    try {
      const res = await fetch(url, { signal: abort.signal, headers: { 'User-Agent': 'FlowFlowBoard-updater' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const chunks = [];
      for await (const c of res.body) {
        alive();
        chunks.push(c);
        if (onData) onData(c.length);
      }
      return Buffer.concat(chunks);
    } catch (e) {
      const why = abort.signal.aborted ? '30 秒没有响应' : (e.cause && (e.cause.code || e.cause.message)) || e.message;
      throw new Error(why);
    } finally {
      clearTimeout(timer);
    }
  }

  async latest() {
    let release;
    try {
      release = JSON.parse(await this.request(API));
    } catch (e) {
      throw new Error(`检查更新失败，无法访问 GitHub：${e.message}`);
    }
    const asset = (release.assets || []).find((a) => /-win-x64\.zip$/.test(a.name));
    return { tag: String(release.tag_name), asset, isNew: newer(String(release.tag_name), this.version) };
  }

  async check() {
    this.log('正在检查更新...');
    const { tag, asset, isNew } = await this.latest();
    if (!isNew) this.log(`已是最新版本 v${this.version}`);
    else this.log(`发现新版本 ${tag}（当前 v${this.version}${asset ? `，${(asset.size / 1048576).toFixed(1)} MB` : ''}）。输入 update confirm 下载并安装，面板会自动重启`);
  }

  async install() {
    if (this.busy) { this.log('更新正在进行中'); return false; }
    this.busy = true;
    try {
      if (fs.existsSync(path.join(ROOT, '.git'))) throw new Error('当前是源码目录，请用 git pull 更新');
      this.log('正在检查更新...');
      const { tag, asset, isNew } = await this.latest();
      if (!isNew) { this.log(`已是最新版本 v${this.version}`); return false; }
      const expected = asset && /^sha256:([0-9a-f]{64})$/.exec(asset.digest || '');
      if (!expected) throw new Error(`${tag} 没有可校验的 Windows 更新包，已取消`);
      this.log(`正在下载 ${tag}（${(asset.size / 1048576).toFixed(1)} MB）...`);
      let got = 0;
      let shown = 0;
      let zip;
      try {
        zip = await this.request(this.mirror + asset.browser_download_url, (n) => {
          got += n;
          if (got > asset.size) throw new Error('文件大小不符');
          const step = Math.floor((got / asset.size) * 5) * 20;
          if (step > shown) { shown = step; this.log(`已下载 ${step}%`); }
        });
      } catch (e) {
        throw new Error(`下载更新包失败：${e.message}。可稍后重试，或在 config.json 的 update.mirror 填写 GitHub 加速地址`);
      }
      if (crypto.createHash('sha256').update(zip).digest('hex') !== expected[1]) throw new Error('更新包校验不通过，已取消');
      const all = readZip(zip);
      const files = new Map([...all].filter(([name]) => MANAGED.test(name)));
      for (const name of ['app/server.js', 'app/main.js', 'runtime/node.exe', 'package.json']) if (!files.has(name)) throw new Error(`更新包缺少 ${name}，已取消`);
      apply(files, UPDATE_DIR);
      const bat = all.get('start.bat');
      const mine = path.join(ROOT, 'start.bat');
      if (bat && fs.existsSync(mine) && !fs.readFileSync(mine).equals(bat)) this.log('[WARN] 新版本的 start.bat 有改动，请稍后从部署包中手动替换');
      this.log(`${tag} 已安装`);
      return true;
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { Updater, RESTART_CODE, UPDATE_DIR, apply, rollback, finish, interrupted, newer };
