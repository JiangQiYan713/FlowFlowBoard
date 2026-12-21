'use strict';
// 模拟小米路由器后台，仅供测试。直接运行：node scripts/mock-router.js [端口]
const crypto = require('crypto');
const http = require('http');
const KEY = 'a2ffa5c9be07488bbb04a3a47d3c5f6a';

const NAMES = ['客厅电视', 'iPhone-15', '办公台式机', 'NAS', '小米手环网关', 'iPad', '<img src=x onerror=alert(1)>', '扫地机器人'];

function createMock({ password = 'router-pass', mode = 1, zeroSpeed = false, noDev = false } = {}) {
  const state = { password, logins: 0, attempts: 0, token: null, lists: 0 };
  const began = Date.now();
  const totals = NAMES.map(() => [1e6, 1e6]);
  let last = began;
  const speeds = (i) => {
    const t = (Date.now() - began) / 1000;
    const d = Math.max(0, (Math.sin(t / (9 + i * 4) + i) + 1) * 4e6 / (i * i + 1));
    return [Math.round(d), Math.round(d / (4 + i) + 2000)];
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = (o) => res.end(JSON.stringify(o));
      const path = req.url.replace('/cgi-bin/luci', '');
      if (path === '/web') return res.end(`<script>var Encrypt = { key: '${KEY}', iv: '64312937' }</script>`);
      if (path === '/api/xqsystem/init_info') return json(mode === null ? { code: 0 } : { code: 0, newEncryptMode: mode });
      if (path === '/api/xqsystem/login') {
        state.attempts++;
        const f = new URLSearchParams(body);
        const h = (s) => crypto.createHash(mode === 0 ? 'sha1' : 'sha256').update(s).digest('hex');
        if (f.get('password') !== h(f.get('nonce') + h(state.password + KEY))) return json({ code: 401, msg: 'not auth' });
        state.logins++;
        state.token = crypto.randomBytes(8).toString('hex');
        return json({ code: 0, token: state.token, url: `/;stok=${state.token}/web/home` });
      }
      const m = /^\/;stok=(\w+)\/api\/(.+)$/.exec(path);
      if (!m || m[1] !== state.token) return json({ code: 401, msg: 'Invalid token' });
      const mac = (i) => `AA:BB:CC:00:00:0${i}`;
      const now = Date.now();
      totals.forEach((t, i) => speeds(i).forEach((s, k) => { t[k] += s * (now - last) / 1000; }));
      last = now;
      const row = (i) => ({
        downspeed: String(zeroSpeed ? 0 : speeds(i)[0]), upspeed: String(zeroSpeed ? 0 : speeds(i)[1]),
        download: String(Math.round(totals[i][0])), upload: String(Math.round(totals[i][1])), online: '100',
      });
      if (m[2] === 'misystem/status') {
        const sum = (k) => String(NAMES.reduce((n, _, i) => n + speeds(i)[k], 0));
        return json({ code: 0, dev: noDev ? [] : NAMES.map((n, i) => ({ mac: mac(i), devname: n, ...row(i) })), wan: { downspeed: sum(0), upspeed: sum(1) } });
      }
      if (m[2].startsWith('misystem/devicelist')) {
        state.lists++;
        return json({ code: 0, list: NAMES.map((n, i) => ({ mac: mac(i), name: n, online: 1, isap: 0, type: i % 3, ip: [{ ip: `192.168.31.${10 + i}`, active: 1 }], statistics: { downspeed: row(i).downspeed, upspeed: row(i).upspeed, online: '100' } })) });
      }
      return json({ code: 404 });
    });
  });
  return { server, state };
}

module.exports = { createMock };
if (require.main === module) {
  const { server } = createMock();
  server.listen(Number(process.argv[2]) || 8931, '127.0.0.1', () => console.log('mock router, password: router-pass'));
}
