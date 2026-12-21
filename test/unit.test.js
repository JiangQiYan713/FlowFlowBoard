'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createSelfSigned } = require('../app/cert');
const Xiaomi = require('../app/drivers/xiaomi');
const { AuthError } = require('../app/drivers/errors');
const { Store } = require('../app/store');
const { createMock } = require('../scripts/mock-router');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffb-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
test('自签名证书结构有效', () => {
  const { cert, key } = createSelfSigned();
  const x = new crypto.X509Certificate(cert);
  assert.ok(x.verify(x.publicKey));
  assert.ok(x.checkPrivateKey(crypto.createPrivateKey(key)));
  assert.match(x.subjectAltName, /DNS:localhost, IP Address:127\.0\.0\.1/);
});

for (const mode of [0, 1, null]) {
  test(`小米登录，加密方式 ${mode}`, async (t) => {
    const { server } = createMock({ mode });
    const d = new Xiaomi({ host: `127.0.0.1:${await listen(server)}` });
    t.after(() => { d.agent.destroy(); server.close(); });
    await assert.rejects(d.login(await d.createCredential('wrong')), AuthError);
    const c = await d.createCredential('router-pass');
    assert.ok(!JSON.stringify(c).includes('router-pass'));
    assert.ok(d.matches(c, 'router-pass') && !d.matches(c, 'wrong'));
    await d.login(c);
    const s = await d.sample();
    assert.strictEqual(s.devices.length, 8);
    assert.strictEqual(s.devices[0].ip, '192.168.31.10');
    assert.ok(s.devices[0].down > 0 && s.wan.down > 0);
  });
}

test('速率恒为 0 时用累计字节推算；没有流量表时用设备列表', async (t) => {
  for (const opt of [{ zeroSpeed: true }, { noDev: true }]) {
    const { server } = createMock(opt);
    const d = new Xiaomi({ host: `127.0.0.1:${await listen(server)}` });
    t.after(() => { d.agent.destroy(); server.close(); });
    await d.login(await d.createCredential('router-pass'));
    await d.sample();
    await sleep(300);
    assert.ok((await d.sample()).devices[0].down > 0, JSON.stringify(opt));
  }
});

test('历史按分钟落盘、重启后可读、过期清理', () => {
  const dataDir = tmp();
  const cfg = { dataDir, keepDays: 7, sampleSeconds: 3 };
  const now = Math.floor(Date.now() / 60e3) * 60e3;
  const a = new Store(cfg, now);
  const at = (t, down) => a.add({ wan: { down, up: 1 }, devices: [{ mac: 'M', name: 'n', ip: '', link: '', down, up: null }] }, t);
  at(now - 120e3, 100); at(now - 117e3, 300); at(now - 60e3, 50);
  a.flush();
  const old = path.join(dataDir, 'history', '2020-01-01.jsonl');
  fs.writeFileSync(old, '{"t":1}\n');
  fs.appendFileSync(path.join(dataDir, 'history', fs.readdirSync(path.join(dataDir, 'history')).pop()), '{"t":12');
  const h = new Store(cfg, now).history('1h', now);
  assert.deepStrictEqual(h.wan.d, [200, 50]);
  assert.deepStrictEqual(h.dev.M.u, [null, null]);
  assert.strictEqual(h.dev.M.info.name, 'n');
  assert.ok(!fs.existsSync(old));
});

