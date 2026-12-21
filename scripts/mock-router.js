'use strict';
// 模拟小米路由器后台，仅供测试。直接运行：node scripts/mock-router.js [端口]
const crypto = require('crypto');
const http = require('http');
const KEY = 'a2ffa5c9be07488bbb04a3a47d3c5f6a';

const NAMES = ['客厅电视', 'iPhone-15', '办公台式机', 'NAS', '小米手环网关', 'iPad', '<img src=x onerror=alert(1)>', '扫地机器人'];

function createMock({ password = 'router-pass', mode = 1, zeroSpeed = false, noDev = false, forwardApi = 'xqsystem' } = {}) {
  const state = { password, logins: 0, attempts: 0, token: null, lists: 0, dmz: false, applied: 0, failAdds: 0, forwards: [
    { name: '网页', proto: 1, srcport: 8443, destip: '192.168.31.13', destport: '443', ftype: 1 },
    { name: '我的世界', proto: 3, srcport: 25565, destip: '192.168.31.12', destport: '25565', ftype: 1 },
    { name: 'BT', proto: 3, srcport: { f: 6881, t: 6889 }, destip: '192.168.31.13', ftype: 2 },
  ], binds: { 'AA:BB:CC:00:00:03': '192.168.31.13' } };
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
      if (m[2] === 'xqnetwork/macbind_info') return json({ code: 0, list: Object.entries(state.binds).map(([k, ip]) => ({ mac: k, ip, name: 'x', tag: 1 })) });
      if (m[2] === 'xqnetwork/mac_bind') {
        if (!new URLSearchParams(body).get('data')) return json({ code: 1523, msg: '参数错误' });
        for (const b of JSON.parse(new URLSearchParams(body).get('data'))) {
          if (b.ip.endsWith('.66')) return json({ code: 1592, msg: '模拟的路由器错误' });
          if (!b.ip.endsWith('.77')) state.binds[b.mac] = b.ip;
        }
        return json({ code: 0 });
      }
      const form = new URLSearchParams(body);
      const first = (r) => (r.srcport.f || r.srcport);
      if (m[2].startsWith(`${forwardApi}/portforward`)) return json({ code: 0, status: state.dmz ? 2 : 1, list: state.forwards });
      if (m[2] === `${forwardApi}/redirect_apply`) { state.applied++; return json({ code: 0 }); }
      if (m[2] === `${forwardApi}/delete_redirect`) {
        const port = Number(form.get('port')) || 0;
        state.forwards = port ? state.forwards.filter((r) => first(r) !== port || r.proto !== Number(form.get('proto'))) : [];
        return json({ code: 0 });
      }
      if ([`${forwardApi}/add_redirect`, `${forwardApi}/add_range_redirect`].includes(m[2])) {
        if (state.failAdds > 0) { state.failAdds--; return json({ code: 1537, msg: '模拟的参数错误' }); }
        const base = { name: form.get('name'), proto: Number(form.get('proto')), destip: form.get('ip') };
        state.forwards.push(m[2].includes('range') ? { ...base, ftype: 2, srcport: { f: Number(form.get('fport')), t: Number(form.get('tport')) } }
          : { ...base, ftype: 1, srcport: Number(form.get('sport')), destport: form.get('dport') });
        return json({ code: 0 });
      }
      if (m[2] === 'xqnetwork/mac_unbind') { delete state.binds[new URLSearchParams(body).get('mac')]; return json({ code: 0 }); }
      if (m[2].startsWith('misystem/devicelist')) {
        state.lists++;
        return json({ code: 0, list: NAMES.map((n, i) => ({ mac: mac(i), name: n, online: 1, isap: 0, type: i % 3, ip: [{ ip: `192.168.31.${10 + i}`, active: 1 }], statistics: { downspeed: row(i).downspeed, upspeed: row(i).upspeed, online: '100' } })) });
      }
      // 真实固件对未注册的接口返回 404 网页
      res.statusCode = 404;
      return res.end('<html><h1>404 Not Found</h1></html>');
    });
  });
  return { server, state };
}

module.exports = { createMock };
if (require.main === module) {
  const { server } = createMock();
  server.listen(Number(process.argv[2]) || 8931, '127.0.0.1', () => console.log('mock router, password: router-pass'));
}
