'use strict';
const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const { load, fill, describe } = require('./config');
const { loadOrCreate, lanAddresses } = require('./cert');
const { createDriver } = require('./drivers');
const { Store, RANGES } = require('./store');
const { Collector } = require('./collector');
const { Forwards } = require('./forwards');
const { Updater, RESTART_CODE } = require('./updater');

const { version } = require('../package.json');
const COOKIE = 'ffb_session';
const FAIL_WINDOW = 10 * 60e3;
const FAIL_LIMIT = 5;
const LISTEN_RETRY = 10e3;
const HELP = [
  'setpassword <密码> - 保存路由器管理密码并自动登录（简写 setpw）',
  'config - 列出所有配置项、当前值和说明',
  'update - 检查更新',
  'update confirm - 下载并安装更新，然后自动重启',
  'stop - 安全关闭服务并停止进程',
  'help - 显示本帮助',
];
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/forwards.js': ['forwards.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const log = (msg) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);

function redact(value, key = '') {
  if (Array.isArray(value)) return value.map((v) => redact(v, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  if (typeof value !== 'string') return value;
  if (/name|ssid|^sn$|token/i.test(key)) return value ? '***' : '';
  return value.replace(/([0-9a-f]{2}[:-]){5}[0-9a-f]{2}/gi, (m) => 'mac-' + crypto.createHash('sha256').update(m.toUpperCase()).digest('hex').slice(0, 6))
    .replace(/\b(\d{1,3}\.){3}(\d{1,3})\b/g, 'x.x.x.$2');
}

// 网页登录状态。只保存会话标识的哈希，重启后浏览器无需重新登录
class Sessions {
  constructor(cfg) {
    this.file = path.join(cfg.dataDir, 'sessions.json');
    this.map = new Map();
    try { this.map = new Map(Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')))); } catch { /* 首次运行 */ }
  }
  static key(id) { return crypto.createHash('sha256').update(id).digest('hex'); }
  has(id) { return this.map.get(Sessions.key(id)) > Date.now(); }
  expires(id) { return this.map.get(Sessions.key(id)); }
  create(expires) {
    const id = crypto.randomBytes(24).toString('base64url');
    this.map.set(Sessions.key(id), expires);
    this.save();
    return id;
  }
  // 同一 IP 免密：记录到期时间，与会话存在同一份文件里
  trust(ip, expires) { this.map.set(`ip:${ip}`, expires); this.save(); }
  trustedUntil(ip) { const expires = this.map.get(`ip:${ip}`); return expires > Date.now() ? expires : 0; }
  delete(id, ip) { this.map.delete(Sessions.key(id)); this.map.delete(`ip:${ip}`); this.save(); }
  clear() { this.map.clear(); this.save(); }
  save() {
    for (const [k, expires] of this.map) if (!(expires > Date.now())) this.map.delete(k);
    fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.map)), { mode: 0o600 });
  }
}

function createApp(cfg, collector, store, forwards) {
  const sessions = new Sessions(cfg);
  // 路由器密码改变后，旧密码登录的网页全部失效
  collector.onPasswordChange = () => sessions.clear();
  const failures = new Map();
  const files = Object.fromEntries(Object.entries(STATIC).map(([url, [file, type]]) => [url, { type, body: fs.readFileSync(path.join(__dirname, 'public', file)) }]));

  function send(req, res, status, body, type = 'application/json; charset=utf-8', headers = {}) {
    let data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const all = {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      ...headers,
    };
    if (data.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      data = zlib.gzipSync(data);
      all['Content-Encoding'] = 'gzip';
    }
    all['Content-Length'] = data.length;
    res.writeHead(status, all);
    res.end(data);
  }

  function sessionId(req) {
    const found = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie || '');
    if (!found) return null;
    return sessions.has(found[1]) ? found[1] : null;
  }

  const clientIp = (req) => String(req.socket.remoteAddress).replace(/^::ffff:/, '');
  const sessionCookie = (id, expires) => ({
    'Set-Cookie': `${COOKIE}=${id}; Path=/; Max-Age=${Math.floor((expires - Date.now()) / 1000)}; HttpOnly; Secure; SameSite=Strict`,
  });

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let text = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { text += c; if (text.length > 4096) { reject(new Error('请求过大')); req.destroy(); } });
      req.on('end', () => { try { resolve(JSON.parse(text) || {}); } catch { resolve({}); } });
      req.on('error', reject);
    });
  }

  async function login(req, res) {
    const ip = clientIp(req);
    const now = Date.now();
    for (const [k, list] of failures) if (list[list.length - 1] < now - FAIL_WINDOW) failures.delete(k);
    const recent = (failures.get(ip) || []).filter((t) => t > now - FAIL_WINDOW);
    if (recent.length >= FAIL_LIMIT) return send(req, res, 429, { error: '尝试次数过多，请 10 分钟后再试' });
    // 先记一次，成功后清除，避免并发请求绕过限制
    recent.push(now);
    failures.set(ip, recent);
    const { password } = await readJson(req);
    if (typeof password !== 'string' || !password) return send(req, res, 400, { error: '请输入密码' });
    let ok;
    try {
      ok = await collector.authenticate(password);
    } catch (e) {
      return send(req, res, 502, { error: e.message });
    }
    if (!ok) return send(req, res, 401, { error: '密码不正确' });
    failures.delete(ip);
    const expires = now + cfg.browserDays * 86400e3;
    if (cfg.trustIpHours) sessions.trust(ip, now + cfg.trustIpHours * 3600e3);
    return send(req, res, 200, { ok: true }, undefined, sessionCookie(sessions.create(expires), expires));
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'https://localhost');
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(files, url.pathname)) {
      const f = files[url.pathname];
      return send(req, res, 200, f.body, f.type);
    }
    if (route === 'POST /api/login') return login(req, res);
    let id = sessionId(req);
    let headers;
    // 免密 IP 只在读取状态时换取会话，不直接放行其他接口：
    // 否则别的网站能借这台设备的浏览器发请求修改路由器，会话 Cookie 的 SameSite 可以挡住
    if (!id && route === 'GET /api/state' && cfg.trustIpHours) {
      const expires = sessions.trustedUntil(clientIp(req));
      if (expires) {
        id = sessions.create(expires);
        headers = sessionCookie(id, expires);
      }
    }
    if (!url.pathname.startsWith('/api/')) return send(req, res, 404, '404', 'text/plain; charset=utf-8');
    if (!id) return send(req, res, 401, { error: '请先登录' });

    if (route === 'GET /api/state') {
      return send(req, res, 200, {
        version,
        router: collector.driver.label,
        state: collector.state,
        message: collector.message,
        sampleSeconds: cfg.sampleSeconds,
        now: Date.now(),
        session: {
          ip: clientIp(req),
          expires: sessions.expires(id),
          trustIpHours: cfg.trustIpHours,
          trustedUntil: cfg.trustIpHours ? sessions.trustedUntil(clientIp(req)) : 0,
        },
        latest: collector.latest,
        today: store.today(),
        aliases: store.aliases,
        bindings: collector.bindings,
      }, undefined, headers);
    }
    if (route === 'GET /api/history') {
      const range = url.searchParams.get('range') || '5m';
      if (!Object.prototype.hasOwnProperty.call(RANGES, range)) return send(req, res, 400, { error: '时间范围无效' });
      return send(req, res, 200, store.history(range));
    }
    if (route === 'GET /api/diagnostics') {
      let raw;
      try { raw = redact(await collector.driver.diagnostics()); } catch (e) { return send(req, res, 502, { error: e.message }); }
      return send(req, res, 200, JSON.stringify({ version, driver: cfg.router.driver, raw }, null, 2), undefined, {
        'Content-Disposition': 'attachment; filename="flowflowboard-diagnostics.json"',
      });
    }
    if (route === 'POST /api/rename' || route === 'POST /api/bind') {
      const body = await readJson(req);
      const mac = String(body.mac);
      if (!Object.prototype.hasOwnProperty.call(store.devices, mac)) return send(req, res, 404, { error: '找不到这台设备' });
      if (url.pathname === '/api/rename') {
        const alias = String(body.alias || '').trim();
        if (alias.length > 40) return send(req, res, 400, { error: '名称最多 40 个字' });
        store.rename(mac, alias);
      } else {
        try { await collector.setBinding(mac, String(body.ip || '').trim()); } catch (e) { return send(req, res, 400, { error: e.message }); }
      }
      return send(req, res, 200, { ok: true });
    }
    if (url.pathname === '/api/forwards' || url.pathname.startsWith('/api/forwards/')) {
      let result;
      try {
        if (route === 'GET /api/forwards') {
          result = await forwards.list();
        } else if (route === 'POST /api/forwards/save') {
          const body = await readJson(req);
          result = await forwards.put(String(body.id || ''), body);
        } else if (route === 'POST /api/forwards/delete') {
          result = await forwards.remove(String((await readJson(req)).id || ''));
        } else {
          return send(req, res, 404, { error: '接口不存在' });
        }
      } catch (e) {
        return send(req, res, 400, { error: e.message });
      }
      return send(req, res, 200, result);
    }
    if (route === 'POST /api/logout') {
      sessions.delete(id, clientIp(req));
      return send(req, res, 200, { ok: true }, undefined, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` });
    }
    return send(req, res, 404, { error: '接口不存在' });
  }

  return (req, res) => handle(req, res).catch((e) => {
    log(`请求处理出错：${e.message}`);
    if (!res.headersSent) send(req, res, 500, { error: '服务器内部错误' }); else res.destroy();
  });
}

// 同一端口：TLS 连接交给 HTTPS，误用 http:// 访问的浏览器跳转到 https://
function createFront(tlsServer, port) {
  return net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(15e3, () => socket.destroy());
    socket.once('readable', () => {
      const first = socket.read();
      if (!first) return socket.destroy();
      if (first[0] === 0x16) {
        socket.setTimeout(0);
        socket.unshift(first);
        tlsServer.emit('connection', socket);
        return undefined;
      }
      const text = first.toString('latin1');
      const target = /^(?:GET|HEAD) (\/[^\s]*) HTTP\/1/.exec(text);
      const host = /\r\nhost:[ \t]*([\w.\-]+|\[[0-9a-f:.]+\])(:\d+)?[ \t]*\r\n/i.exec(text);
      if (!target || !host) return socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return socket.end(`HTTP/1.1 307 Temporary Redirect\r\nLocation: https://${host[1]}${host[2] || (port === 443 ? '' : ':' + port)}${target[1]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
  });
}

// 本机访问路由器时使用的地址，也就是真正的局域网地址（不会发出数据包）
function primaryAddress(host) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const done = (ip) => { socket.close(); resolve(ip); };
    socket.once('error', () => done(null));
    socket.connect(80, host, () => done(socket.address().address));
  });
}

async function printAddresses(cfg, host) {
  const url = (ip) => `https://${net.isIPv6(ip) ? `[${ip}]` : ip}:${cfg.port}`;
  if (cfg.listen[0] !== '0.0.0.0' && cfg.listen[0] !== '::') {
    for (const ip of cfg.listen) log(`${ip.startsWith('127.') || ip === '::1' ? '本机访问：  ' : '局域网访问：'}${url(ip)}`);
    return;
  }
  log(`本机访问：  ${url('127.0.0.1')}`);
  const all = lanAddresses();
  const primary = await primaryAddress(host);
  const main = all.includes(primary) ? [primary] : all;
  for (const ip of main) log(`局域网访问：${url(ip)}`);
  const others = all.filter((ip) => !main.includes(ip));
  if (others.length) log(`其他网卡（多为虚拟网卡，可忽略）：${others.join('、')}。如需关闭，请在 config.json 的 listen 中只填要开放的 IP`);
}

function main() {
  const cfg = load();
  try {
    const added = fill();
    if (added.length) log(`已在 config.json 补上缺少的配置项：${added.join('、')}。输入 config 查看说明`);
  } catch (e) {
    log(`[WARN] 无法补全 config.json，缺少的配置项按默认值运行：${e.message}`);
  }
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const driver = createDriver(cfg.router);
  const store = new Store(cfg);
  const collector = new Collector(cfg, driver, store, log);
  const forwards = new Forwards(cfg, collector, log);
  // 定期对照，记录在小米后台新建或修改的规则
  collector.onSlowTick = () => forwards.list().catch((e) => log(`读取端口转发失败：${e.message}`));
  const updater = new Updater(cfg, version, log);
  const pair = loadOrCreate(cfg);
  const tlsServer = https.createServer({ cert: pair.cert, key: pair.key, minVersion: 'TLSv1.2' }, createApp(cfg, collector, store, forwards));
  tlsServer.on('tlsClientError', (e, socket) => socket.destroy());

  let stopping = false;
  const stop = (code = 0) => {
    if (stopping) return;
    stopping = true;
    log(code === RESTART_CODE ? '正在重启...' : '正在停止...');
    collector.stop();
    try { store.flush(); } catch (e) { log(`保存历史失败：${e.message}`); }
    if (code === 0) log('已停止');
    process.exit(code);
  };

  function listen(ip) {
    const front = createFront(tlsServer, cfg.port);
    let warned = false;
    return new Promise((resolve) => {
      front.on('error', (e) => {
        if (e.code === 'EADDRNOTAVAIL') {
          // 开机时网卡可能还没就绪，或 IP 已经变化：保持运行并重试
          if (!warned) log(`[WARN] 本机当前没有 IP ${ip}，每 10 秒重试一次。现有 IP：${lanAddresses().join('、') || '无'}；如果 IP 已变化，请修改 config.json 的 listen`);
          warned = true;
          setTimeout(() => front.listen(cfg.port, ip), LISTEN_RETRY);
          resolve();
          return;
        }
        const why = e.code === 'EADDRINUSE' ? `端口 ${cfg.port} 已被占用，请在 config.json 中修改 port`
          : e.code === 'EACCES' ? `没有权限使用端口 ${cfg.port}，请在 config.json 中修改 port` : e.message;
        console.error(`[ERROR] 启动失败：${why}`);
        process.exit(1);
      });
      front.on('listening', () => {
        if (warned) log(`已开始监听 ${ip}:${cfg.port}`);
        resolve();
      });
      front.listen(cfg.port, ip);
    });
  }

  Promise.all(cfg.listen.map(listen)).then(async () => {
    log(`FlowFlowBoard v${version} 启动成功（PID ${process.pid}）`);
    if (process.send) process.send('ready');
    if (pair.created) log('已生成自签名证书：data/cert.pem');
    await printAddresses(cfg, driver.host);
    if (!collector.credential) log('首次使用：输入 setpw 路由器管理密码，或打开上面的地址登录');
    log('输入 help 查看可用命令');
    collector.start();
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(signal, () => stop());
  process.on('message', (m) => { if (m === 'stop') stop(); });
  process.on('disconnect', () => stop());

  async function setPassword(password) {
    if (!password) { log('用法：setpw 路由器管理密码'); return; }
    log('正在用路由器验证密码...');
    if (await collector.setPassword(password)) log('密码已保存（只保存哈希），以后启动会自动登录路由器');
    else log('[ERROR] 路由器拒绝了这个密码，没有保存');
  }

  async function command(text) {
    const [, word, rest] = /^(\S*)\s*(.*)$/.exec(text.trim());
    const cmd = `${word} ${rest}`.trim().toLowerCase().replace(/\s+/g, ' ');
    if (/^(stop|exit|quit)$/.test(cmd)) stop();
    else if (/^(setpassword|setpw)$/i.test(word)) await setPassword(rest);
    else if (cmd === 'help') for (const h of HELP) log(h);
    else if (cmd === 'config') {
      log('配置文件 config.json，修改后重启生效：');
      for (const d of describe()) log(d);
    }
    else if (cmd === 'update') await updater.check();
    else if (cmd === 'update confirm') { if (await updater.install()) stop(RESTART_CODE); }
    // 不回显参数，以免把输错命令时附带的密码写进日志
    else if (cmd) log(`未知命令：${word.slice(0, 20)}。输入 help 查看可用命令`);
  }
  let line = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('error', () => {});
  process.stdin.on('data', (chunk) => {
    const lines = (line + chunk).split(/[\r\n]+/);
    line = lines.pop().slice(-256);
    for (const l of lines) command(l).catch((e) => log(`[ERROR] ${e.message}`));
  });
}

try {
  main();
} catch (e) {
  console.error(`[ERROR] 启动失败：${e.message}`);
  process.exit(1);
}
