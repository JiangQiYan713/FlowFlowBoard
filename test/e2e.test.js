'use strict';
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createMock } = require('../scripts/mock-router');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffb-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  throw new Error('等待超时');
}

function start(cfg, dir = tmp()) {
  fs.writeFileSync(path.join(dir, 'config.json'), '\uFEFF' + JSON.stringify(cfg));
  const child = spawn(process.execPath, [path.join(__dirname, '../app/server.js')], { env: { ...process.env, FFB_CONFIG: path.join(dir, 'config.json'), FFB_DATA: path.join(dir, 'data') } });
  const app = { child, dir, out: '' };
  child.stdout.on('data', (c) => { app.out += c; });
  child.stderr.on('data', (c) => { app.out += c; });
  app.exit = new Promise((r) => child.on('exit', r));
  return app;
}
function call(port, method, url, { body, cookie, localAddress } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path: url, method, localAddress, rejectUnauthorized: false, agent: false, headers: cookie ? { cookie } : {} }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

test('完整流程', { timeout: 60e3 }, async (t) => {
  const { server, state } = createMock();
  const routerPort = await listen(server);
  const port = await freePort();
  const cfg = { port, listen: '127.0.0.1', router: { host: `127.0.0.1:${routerPort}` }, sampleSeconds: 2 };
  let app = start(cfg);
  t.after(() => { app.child.kill('SIGKILL'); server.closeAllConnections?.(); server.close(); });
  await until(() => app.out.includes('启动成功'));

  // http 自动跳转
  const redirect = await new Promise((r) => http.get({ port, host: '127.0.0.1', path: '/?a=1', agent: false }, r));
  assert.strictEqual(redirect.statusCode, 307);
  assert.strictEqual(redirect.headers.location, `https://127.0.0.1:${port}/?a=1`);

  assert.strictEqual((await call(port, 'GET', '/')).status, 200);
  for (const url of ['/api/state', '/api/history', '/api/diagnostics']) assert.strictEqual((await call(port, 'GET', url)).status, 401);
  assert.strictEqual((await call(port, 'GET', '/../config.json')).status, 404);
  assert.strictEqual((await call(port, 'POST', '/api/login', { body: { password: 'bad' } })).status, 401);
  const ok = await call(port, 'POST', '/api/login', { body: { password: 'router-pass' } });
  assert.strictEqual(ok.status, 200);
  assert.match(ok.headers['set-cookie'][0], /HttpOnly; Secure; SameSite=Strict/);
  const cookie = ok.headers['set-cookie'][0].split(';')[0];
  const get = async (u) => (await call(port, 'GET', u, { cookie })).json();
  await until(async () => (await get('/api/state')).state === 'ok');
  assert.strictEqual((await get('/api/state')).latest.devices.length, 8);
  await until(async () => (await get('/api/history?range=5m')).t.length >= 2);
  const diag = await call(port, 'GET', '/api/diagnostics', { cookie });
  assert.ok(!/AA:BB|NAS|192\.168/.test(diag.text));

  // 登录过期后自动重新登录
  state.token = 'expired';
  await until(() => state.logins === 2);
  await until(async () => (await get('/api/state')).state === 'ok');

  // 面板输错密码不会打到路由器；多次输错会被限制
  const before = state.attempts;
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call(port, 'POST', '/api/login', { body: { password: 'bad' } })).status);
  assert.deepStrictEqual(codes, [401, 401, 401, 401, 401, 429]);
  assert.strictEqual(state.attempts, before);

  // 端口占用时退出码为 1
  const clash = start(cfg);
  assert.strictEqual(await clash.exit, 1);
  assert.match(clash.out, /已被占用/);

  // stop 命令安全退出，重启后自动恢复采集
  app.child.stdin.write('stop\r\n');
  assert.strictEqual(await app.exit, 0);
  assert.strictEqual(fs.readdirSync(path.join(app.dir, 'data/history')).length >= 1, true);
  app = start(cfg, app.dir);
  await until(() => app.out.includes('路由器状态：已连接'));
  // 网页登录在重启后仍有效，磁盘上没有会话标识原文
  assert.strictEqual((await call(port, 'GET', '/api/state', { cookie })).status, 200);
  assert.ok(!fs.readFileSync(path.join(app.dir, 'data/sessions.json'), 'utf8').includes(cookie.split('=')[1]));

  // 路由器密码改变后只尝试一次，不反复重试
  state.password = 'changed';
  state.token = 'expired';
  const n = state.attempts;
  await until(() => app.out.includes('密码被拒绝'));
  await sleep(4500);
  assert.strictEqual(state.attempts, n + 1);
  assert.strictEqual((await call(port, 'POST', '/api/login', { body: { password: 'changed' } })).status, 200);
  assert.strictEqual((await call(port, 'GET', '/api/history', { cookie })).status, 401);
});

test('同一 IP 登录后免密', { timeout: 40e3 }, async (t) => {
  const { server, state: router } = createMock();
  const cfg = { port: await freePort(), listen: '127.0.0.1', router: { host: `127.0.0.1:${await listen(server)}` }, sampleSeconds: 2, trustIpHours: 24, browserDays: 10 };
  let app = start(cfg);
  t.after(() => { app.child.kill('SIGKILL'); server.closeAllConnections?.(); server.close(); });
  await until(() => app.out.includes('启动成功'));
  const file = path.join(app.dir, 'data/sessions.json');
  const restart = async (extra, edit) => {
    app.child.stdin.write('stop\r\n');
    assert.strictEqual(await app.exit, 0);
    if (edit) fs.writeFileSync(file, JSON.stringify(edit(JSON.parse(fs.readFileSync(file, 'utf8')))));
    app = start({ ...cfg, ...extra }, app.dir);
    await until(() => app.out.includes('启动成功'));
  };
  const state = (opt) => call(cfg.port, 'GET', '/api/state', opt);
  const login = (password = 'router-pass') => call(cfg.port, 'POST', '/api/login', { body: { password } });
  assert.strictEqual((await call(cfg.port, 'POST', '/api/login', { body: { password: 'bad' } })).status, 401);
  assert.strictEqual((await state()).status, 401);
  assert.strictEqual((await login()).status, 200);
  await restart();
  // 没有 Cookie：换取会话，有效期不超过 24 小时
  const res = await state();
  assert.strictEqual(res.status, 200);
  const [, cookie, age] = /^(ffb_session=[\w-]+);.*Max-Age=(\d+); HttpOnly; Secure; SameSite=Strict$/.exec(res.headers['set-cookie'][0]);
  assert.ok(age > 86000 && age <= 86400);
  assert.strictEqual((await state({ cookie })).headers['set-cookie'], undefined);
  // 会话信息：由免密换来的会话与免密同时到期
  const { session, now } = res.json();
  assert.strictEqual(session.ip, '127.0.0.1');
  assert.strictEqual(session.expires, session.trustedUntil);
  assert.ok(session.trustedUntil > now + 86000e3 && session.trustedUntil <= now + 86400e3);
  assert.strictEqual((await call(cfg.port, 'GET', '/api/history', { cookie })).status, 200);
  // 没有会话时其他接口仍然拒绝；其他 IP 不受影响
  for (const [m, u] of [['GET', '/api/history'], ['POST', '/api/forwards/delete'], ['POST', '/api/rename'], ['POST', '/api/logout']]) assert.strictEqual((await call(cfg.port, m, u)).status, 401);
  if (process.platform === 'linux') assert.strictEqual((await state({ localAddress: '127.0.0.2' })).status, 401);
  // 退出后立即需要密码
  assert.strictEqual((await call(cfg.port, 'POST', '/api/logout', { cookie })).status, 200);
  assert.strictEqual((await state()).status, 401);
  // 到期后需要密码
  assert.strictEqual((await login()).status, 200);
  await restart({}, (s) => { assert.ok(s['ip:127.0.0.1']); return { ...s, 'ip:127.0.0.1': Date.now() - 1 }; });
  assert.strictEqual((await state()).status, 401);
  // 路由器密码改变后失效
  assert.strictEqual((await login()).status, 200);
  assert.strictEqual((await state()).status, 200);
  router.password = 'changed';
  app.child.stdin.write('setpw changed\r\n');
  await until(() => app.out.includes('密码已保存'));
  assert.strictEqual((await state()).status, 401);
  // 设为 0 时关闭，已有的记录也不再生效
  assert.strictEqual((await login('changed')).status, 200);
  await restart({ trustIpHours: undefined });
  assert.strictEqual((await state()).status, 401);
  const again = await login('changed');
  const off = (await state({ cookie: again.headers['set-cookie'][0].split(';')[0] })).json();
  assert.ok(off.session.expires > off.now + 9.9 * 86400e3 && off.session.expires <= off.now + 10 * 86400e3);
  assert.deepStrictEqual([off.session.trustIpHours, off.session.trustedUntil], [0, 0]);
});

test('setpw 保存密码并自动登录', { timeout: 40e3 }, async (t) => {
  const { server, state } = createMock({ password: 'My Pass#1' });
  const cfg = { port: await freePort(), listen: '127.0.0.1', router: { host: `127.0.0.1:${await listen(server)}` }, sampleSeconds: 2 };
  let app = start(cfg);
  t.after(() => { app.child.kill('SIGKILL'); server.closeAllConnections?.(); server.close(); });
  await until(() => app.out.includes('启动成功'));
  app.child.stdin.write('help\r\n');
  await until(() => app.out.includes('stop - 安全关闭服务并停止进程'));
  app.child.stdin.write('setpw\r\n');
  await until(() => app.out.includes('用法：setpw'));
  app.child.stdin.write('setpw wrong\r\n');
  await until(() => app.out.includes('没有保存'));
  assert.ok(!fs.existsSync(path.join(app.dir, 'data/credential.json')));
  app.child.stdin.write('SetPassword My Pass#1\r\n');
  await until(() => app.out.includes('密码已保存') && app.out.includes('路由器状态：已连接'));
  // 已连接时输错，不影响原有凭据和采集
  app.child.stdin.write('setpw wrong2\r\n');
  await until(() => app.out.split('没有保存').length === 3);
  app.child.stdin.write('setpasswrd My Pass#1\r\n');
  await until(() => app.out.includes('未知命令：setpasswrd'));
  assert.ok(!app.out.includes('Pass#1') && !app.out.includes('wrong'));
  app.child.stdin.write('stop\r\n');
  assert.strictEqual(await app.exit, 0);
  const n = state.logins;
  app = start(cfg, app.dir);
  await until(() => app.out.includes('路由器状态：已连接'));
  assert.strictEqual(state.logins, n + 1);
});

test('重命名与静态 DHCP', { timeout: 40e3 }, async (t) => {
  const { server, state } = createMock();
  const cfg = { port: await freePort(), listen: '127.0.0.1', router: { host: `127.0.0.1:${await listen(server)}` }, sampleSeconds: 2 };
  // 模拟路由器监听在 127.0.0.1，网段检查用的地址单独改写
  const { Collector } = require('../app/collector');
  const { Store } = require('../app/store');
  const Xiaomi = require('../app/drivers/xiaomi');
  const app = start(cfg);
  t.after(() => { app.child.kill('SIGKILL'); server.closeAllConnections?.(); server.close(); });
  await until(() => app.out.includes('启动成功'));
  const ok = await call(cfg.port, 'POST', '/api/login', { body: { password: 'router-pass' } });
  const cookie = ok.headers['set-cookie'][0].split(';')[0];
  const post = (url, body) => call(cfg.port, 'POST', url, { cookie, body });
  const get = async () => (await call(cfg.port, 'GET', '/api/state', { cookie })).json();
  await until(async () => (await get()).bindings);
  const mac = 'AA:BB:CC:00:00:00';
  assert.strictEqual((await call(cfg.port, 'POST', '/api/rename', { body: { mac, alias: 'x' } })).status, 401);
  assert.strictEqual((await post('/api/rename', { mac: '__proto__', alias: 'x' })).status, 404);
  assert.strictEqual((await post('/api/rename', { mac, alias: '字'.repeat(41) })).status, 400);
  assert.strictEqual((await post('/api/rename', { mac, alias: ' 电视 ' })).status, 200);
  let s = await get();
  assert.strictEqual(s.aliases[mac], '电视');
  assert.strictEqual(s.latest.devices[0].name, '客厅电视');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(app.dir, 'data/aliases.json'))), { [mac]: '电视' });
  await post('/api/rename', { mac, alias: '' });
  assert.deepStrictEqual((await get()).aliases, {});
  assert.match((await post('/api/bind', { mac, ip: '192.168.31.50' })).json().error, /127\.0\.0\. 开头/);

  const dataDir = tmp();
  const store = new Store({ dataDir, keepDays: 7, sampleSeconds: 2 });
  const driver = new Xiaomi(cfg.router);
  const c = new Collector({ ...cfg, dataDir, router: { driver: 'xiaomi' } }, driver, store, () => {});
  t.after(() => { c.stop(); driver.agent.destroy(); });
  assert.ok(await c.setPassword('router-pass'));
  await until(() => c.bindings);
  driver.host = '192.168.31.1';
  const net4 = driver.request;
  driver.request = function request(...a) { this.host = '127.0.0.1'; const p = net4.apply(this, a); this.host = '192.168.31.1'; return p; };
  await c.setBinding(mac, '192.168.31.50');
  assert.strictEqual(c.bindings[mac], '192.168.31.50');
  assert.strictEqual(state.binds['AA:BB:CC:00:00:03'], '192.168.31.13');
  for (const [ip, why] of [['abc', /正确的 IP/], ['10.0.0.5', /开头/], ['192.168.31.1', /路由器自己/], ['192.168.31.255', /1-254/], ['192.168.31.13', /已绑定给 NAS/], ['192.168.31.11', /正被 iPhone-15 使用/], ['192.168.31.66', /模拟的路由器错误/], ['192.168.31.77', /没有保存/]]) {
    await assert.rejects(c.setBinding(mac, ip), why);
  }
  assert.strictEqual(state.binds[mac], '192.168.31.50');
  await c.setBinding(mac, '');
  assert.deepStrictEqual(state.binds, { 'AA:BB:CC:00:00:03': '192.168.31.13' });
});

test('stdin 关闭后继续运行；配置错误时给出提示', { timeout: 20e3 }, async () => {
  const app = start({ port: await freePort(), listen: '127.0.0.1' });
  app.child.stdin.end();
  await until(() => app.out.includes('启动成功'));
  await sleep(500);
  assert.strictEqual(app.child.exitCode, null);
  app.child.kill('SIGKILL');
  const bad = start({ port: 'abc' });
  assert.strictEqual(await bad.exit, 1);
  assert.match(bad.out, /port 必须是/);
});

test('config.json 自动补全并可在控制台查看', { timeout: 20e3 }, async () => {
  const { fill, FIELDS, load } = require('../app/config');
  // 部署包自带的 config.json 必须包含全部配置项，且与默认值一致
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../config.json'), 'utf8'));
  const flat = Object.entries(shipped).flatMap(([k, v]) => (typeof v === 'object' ? Object.entries(v).map(([s, x]) => [`${k}.${s}`, x]) : [[k, v]]));
  assert.deepStrictEqual(flat, FIELDS.map(([name, value]) => [name, value]));
  const port = await freePort();
  const app = start({ port, listen: ['127.0.0.1'], router: { host: '127.0.0.1:1', extra: 'x' }, trustIpHours: 24, note: '我的备注' });
  await until(() => app.out.includes('启动成功'));
  const file = path.join(app.dir, 'config.json');
  const text = fs.readFileSync(file, 'utf8');
  assert.deepStrictEqual(JSON.parse(text), { port, listen: ['127.0.0.1'], https: { certFile: '', keyFile: '' }, router: { host: '127.0.0.1:1', extra: 'x', driver: 'xiaomi' }, update: { mirror: '' }, browserDays: 30, trustIpHours: 24, sampleSeconds: 3, keepDays: 7, note: '我的备注' });
  assert.match(app.out, /已在 config\.json 补上.*browserDays/);
  assert.deepStrictEqual(fill(file), []);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
  app.child.stdin.write('config\r\n');
  await until(() => app.out.includes('keepDays = 7'));
  for (const [name] of FIELDS) assert.ok(app.out.includes(`${name} = `));
  assert.ok(app.out.includes('trustIpHours = 24'));
  app.child.stdin.write('stop\r\n');
  assert.strictEqual(await app.exit, 0);
  // 文件不存在时生成一份；格式错误时报错且不改动
  const missing = path.join(tmp(), 'config.json');
  assert.strictEqual(fill(missing).length, FIELDS.length);
  assert.strictEqual(load(missing).browserDays, 30);
  assert.strictEqual(load(missing).trustIpHours, 0);
  fs.writeFileSync(missing, '{"port": 1,}');
  const bad = spawn(process.execPath, [path.join(__dirname, '../app/server.js')], { env: { ...process.env, FFB_CONFIG: missing, FFB_DATA: path.dirname(missing) } });
  assert.strictEqual(await new Promise((r) => bad.on('exit', r)), 1);
  assert.strictEqual(fs.readFileSync(missing, 'utf8'), '{"port": 1,}');
});
