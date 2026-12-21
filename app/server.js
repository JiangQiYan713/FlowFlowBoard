'use strict';
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const { load } = require('./config');
const { loadOrCreate, lanAddresses } = require('./cert');
const { createDriver } = require('./drivers');
const { Store, RANGES } = require('./store');
const { Collector } = require('./collector');

const { version } = require('../package.json');
const COOKIE = 'ffb_session';
const SESSION_MS = 30 * 86400e3;
const FAIL_WINDOW = 10 * 60e3;
const FAIL_LIMIT = 5;
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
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

function createApp(cfg, collector, store) {
  const sessions = new Map();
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
    const expires = sessions.get(found[1]);
    if (expires > Date.now()) return found[1];
    sessions.delete(found[1]);
    return null;
  }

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
    const ip = req.socket.remoteAddress;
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
    const id = crypto.randomBytes(24).toString('base64url');
    sessions.set(id, now + SESSION_MS);
    return send(req, res, 200, { ok: true }, undefined, {
      'Set-Cookie': `${COOKIE}=${id}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; Secure; SameSite=Strict`,
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'https://localhost');
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(files, url.pathname)) {
      const f = files[url.pathname];
      return send(req, res, 200, f.body, f.type);
    }
    if (route === 'POST /api/login') return login(req, res);
    const id = sessionId(req);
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
        latest: collector.latest,
        today: store.today(),
      });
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
    if (route === 'POST /api/logout') {
      sessions.delete(id);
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

function main() {
  const cfg = load();
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const driver = createDriver(cfg.router);
  const store = new Store(cfg);
  const collector = new Collector(cfg, driver, store, log);
  const pair = loadOrCreate(cfg);
  const tlsServer = https.createServer({ cert: pair.cert, key: pair.key, minVersion: 'TLSv1.2' }, createApp(cfg, collector, store));
  tlsServer.on('tlsClientError', (e, socket) => socket.destroy());
  const front = createFront(tlsServer, cfg.port);

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log('正在停止...');
    collector.stop();
    try { store.flush(); } catch (e) { log(`保存历史失败：${e.message}`); }
    log('已停止');
    process.exit(0);
  };

  front.on('error', (e) => {
    const why = e.code === 'EADDRINUSE' ? `端口 ${cfg.port} 已被占用，请在 config.json 中修改 port`
      : e.code === 'EACCES' ? `没有权限使用端口 ${cfg.port}，请在 config.json 中修改 port` : e.message;
    console.error(`[ERROR] 启动失败：${why}`);
    process.exit(1);
  });
  front.listen(cfg.port, cfg.listen, () => {
    log(`FlowFlowBoard v${version} 启动成功（PID ${process.pid}）`);
    if (pair.created) log('已生成自签名证书：data/cert.pem');
    log(`本机访问： https://127.0.0.1:${cfg.port}`);
    if (cfg.listen === '0.0.0.0') for (const ip of lanAddresses()) log(`局域网访问：https://${ip}:${cfg.port}`);
    if (!collector.credential) log('首次使用：请打开上面的地址，用路由器管理密码登录');
    log('输入 stop 可安全停止');
    collector.start();
  });

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGBREAK', stop);
  process.on('SIGHUP', stop);
  let line = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('error', () => {});
  process.stdin.on('data', (chunk) => {
    const lines = (line + chunk).split(/[\r\n]+/);
    line = lines.pop().slice(-64);
    if (lines.some((l) => /^(stop|exit|quit)$/i.test(l.trim()))) stop();
  });
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`[ERROR] 启动失败：${e.message}`);
    process.exit(1);
  }
}

module.exports = { redact };
