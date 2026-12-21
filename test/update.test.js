'use strict';
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { newer } = require('../app/updater');
const { readZip } = require('../app/zip');

const REPO = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffb-up-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
async function until(fn, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return;
  throw new Error('等待超时：' + what());
}
async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}
const connects = (port, host) => new Promise((r) => {
  const s = net.connect(port, host, () => { s.destroy(); r(true); });
  s.on('error', () => r(false));
});

function layout(version, edit) {
  const dir = tmp();
  fs.cpSync(path.join(REPO, 'app'), path.join(dir, 'app'), { recursive: true });
  for (const f of ['README.md', 'start.bat']) fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
  if (edit) edit(dir);
  return dir;
}
async function setup(t, { edit, digest } = {}) {
  const root = layout('1.1.0', (d) => fs.writeFileSync(path.join(d, 'app/obsolete.js'), '// old'));
  const next = layout('9.9.9', (d) => {
    fs.mkdirSync(path.join(d, 'runtime'));
    fs.writeFileSync(path.join(d, 'runtime/node.exe'), 'fake');
    fs.writeFileSync(path.join(d, 'config.json'), '{"port":1}');
    if (edit) edit(d);
  });
  const file = path.join(tmp(), 'p.zip');
  execFileSync('zip', ['-qr', file, '.'], { cwd: next });
  const zip = fs.readFileSync(file);
  const server = http.createServer((req, res) => {
    if (req.url === '/zip') return res.end(zip);
    return res.end(JSON.stringify({ tag_name: 'v9.9.9', assets: [{ name: 'x-win-x64.zip', size: zip.length, digest: digest || 'sha256:' + crypto.createHash('sha256').update(zip).digest('hex'), browser_download_url: `http://127.0.0.1:${server.address().port}/zip` }] }));
  });
  const apiPort = await listen(server);
  const port = await freePort();
  const config = JSON.stringify({ port, listen: ['127.0.0.2'] });
  fs.writeFileSync(path.join(root, 'config.json'), config);
  const child = spawn(process.execPath, [path.join(root, 'app/server.js')], { env: { ...process.env, FFB_DATA: '', FFB_CONFIG: '', FFB_UPDATE_API: `http://127.0.0.1:${apiPort}/` } });
  const app = { root, port, config, child, out: '' };
  for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { app.out += c; });
  app.exit = new Promise((r) => child.on('exit', r));
  app.wait = (text) => until(() => app.out.includes(text), () => `${text}\n${app.out}`);
  t.after(() => { child.kill('SIGKILL'); server.closeAllConnections?.(); server.close(); });
  await app.wait('v1.1.0 启动成功');
  return app;
}
const version = (root) => JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;

test('版本比较', () => {
  assert.ok(newer('v1.10.0', '1.9.9') && !newer('v1.1.0', '1.1.0') && !newer('v1.0.9', '1.1.0'));
});

test('zip 拒绝越界路径', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'aaaa'), 'x');
  execFileSync('zip', ['-q', path.join(dir, 'z.zip'), 'aaaa'], { cwd: dir });
  const buf = Buffer.from(fs.readFileSync(path.join(dir, 'z.zip')).toString('latin1').replaceAll('aaaa', '../a'), 'latin1');
  assert.throws(() => readZip(buf), /不安全/);
});

test('只监听指定 IP；update 检查；update confirm 更新并重启', { timeout: 40e3 }, async (t) => {
  const app = await setup(t);
  assert.strictEqual(await connects(app.port, '127.0.0.2'), true);
  assert.strictEqual(await connects(app.port, '127.0.0.1'), false);
  app.child.stdin.write('update\r\n');
  await app.wait('发现新版本 v9.9.9');
  assert.strictEqual(version(app.root), '1.1.0');
  app.child.stdin.write('update confirm\r\n');
  await app.wait('v9.9.9 启动成功');
  assert.strictEqual(version(app.root), '9.9.9');
  // 用户的值不变，缺少的配置项自动补上
  const after = JSON.parse(fs.readFileSync(path.join(app.root, 'config.json'), 'utf8'));
  assert.deepStrictEqual({ ...after, ...JSON.parse(app.config) }, after);
  assert.ok(!fs.existsSync(path.join(app.root, 'app/obsolete.js')));
  assert.strictEqual(await connects(app.port, '127.0.0.2'), true);
  await until(() => !fs.readdirSync(path.join(app.root, 'data/update')).length, () => '清理更新目录');
  // 重启后仍能接收命令
  app.child.stdin.write('stop\r\n');
  assert.strictEqual(await app.exit, 0);
});

test('校验不通过时不改动任何文件', { timeout: 30e3 }, async (t) => {
  const app = await setup(t, { digest: 'sha256:' + '0'.repeat(64) });
  app.child.stdin.write('update confirm\n');
  await app.wait('校验不通过');
  assert.strictEqual(version(app.root), '1.1.0');
  assert.strictEqual(await connects(app.port, '127.0.0.2'), true);
});

test('新版本无法启动时恢复旧版本', { timeout: 40e3 }, async (t) => {
  const app = await setup(t, { edit: (d) => fs.writeFileSync(path.join(d, 'app/main.js'), 'throw new Error("broken")') });
  app.out = '';
  app.child.stdin.write('update confirm\n');
  await app.wait('已恢复旧版本');
  await app.wait('v1.1.0 启动成功');
  assert.strictEqual(version(app.root), '1.1.0');
  assert.ok(fs.existsSync(path.join(app.root, 'app/obsolete.js')));
  assert.ok(!fs.existsSync(path.join(app.root, 'runtime/node.exe')));
});

test('指定的 IP 不存在时保持运行并提示', { timeout: 20e3 }, async (t) => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ port: await freePort(), listen: ['203.0.113.9', '127.0.0.1'] }));
  const child = spawn(process.execPath, [path.join(REPO, 'app/server.js')], { env: { ...process.env, FFB_CONFIG: path.join(dir, 'c.json'), FFB_DATA: dir } });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  await until(() => out.includes('本机当前没有 IP 203.0.113.9') && out.includes('启动成功'), () => out);
  assert.strictEqual(child.exitCode, null);
});
