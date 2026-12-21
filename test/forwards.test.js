'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Forwards } = require('../app/forwards');
const Xiaomi = require('../app/drivers/xiaomi');
const { createMock } = require('../scripts/mock-router');

async function setup(t, options) {
  const { server, state } = createMock(options);
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const driver = new Xiaomi({ host: `127.0.0.1:${port}` });
  t.after(() => { driver.agent.destroy(); server.close(); });
  await driver.login(await driver.createCredential('router-pass'));
  // 请求发往模拟路由器，网段检查仍按真实地址
  const send = driver.request;
  driver.request = function request(...a) { this.host = '127.0.0.1'; const p = send.apply(this, a); this.host = '192.168.31.1'; return p; };
  driver.host = '192.168.31.1';
  const cfg = { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ffb-fw-')) };
  const collector = { driver, state: 'ok' };
  const make = () => { const f = new Forwards(cfg, collector, () => {}); f.retryMs = 10; return f; };
  return { state, cfg, make, fw: make() };
}
const input = (o) => ({ name: '测试', group: '', proto: 'tcp', external: '9000', ip: '192.168.31.50', port: '90', ...o });
const by = (view, id) => view.list.find((r) => r.id === id);

test('读取单端口与端口段，已有规则的时间为未知', async (t) => {
  const { fw } = await setup(t);
  const v = await fw.list();
  assert.deepStrictEqual(v.list.map((r) => [r.id, r.from, r.to, r.port, r.created]), [['tcp-8443', 8443, 8443, 443, null], ['both-25565', 25565, 25565, 25565, null], ['both-6881', 6881, 6889, null, null]]);
});

test('新建、改内容、改端口、改分组、删除', async (t) => {
  const { fw, state, make, cfg } = await setup(t);
  await fw.list();
  let v = await fw.put('', input({ group: '游戏' }));
  const { created } = by(v, 'tcp-9000');
  assert.ok(created && by(v, 'tcp-9000').group === '游戏');
  assert.strictEqual(state.applied, 1);
  await new Promise((r) => setTimeout(r, 5));
  // 同端口修改
  v = await fw.put('tcp-9000', input({ group: '游戏', ip: '192.168.31.51' }));
  assert.strictEqual(by(v, 'tcp-9000').ip, '192.168.31.51');
  assert.ok(by(v, 'tcp-9000').created === created && by(v, 'tcp-9000').updated > created);
  // 改成端口段并换协议，创建时间保留，旧记录消失
  v = await fw.put('tcp-9000', input({ group: '游戏', proto: 'both', external: '9100-9110' }));
  assert.ok(!by(v, 'tcp-9000') && by(v, 'both-9100').created === created && by(v, 'both-9100').port === null);
  // 只改分组时不触碰路由器
  const applied = state.applied;
  v = await fw.put('both-9100', input({ group: '其他', proto: 'both', external: '9100-9110' }));
  assert.ok(by(v, 'both-9100').group === '其他' && state.applied === applied);
  // 重启后仍在
  assert.strictEqual(by(await make().list(), 'both-9100').group, '其他');
  v = await fw.remove('both-9100');
  assert.strictEqual(v.list.length, 3);
  assert.strictEqual(fs.readFileSync(path.join(cfg.dataDir, 'forwards-backup.jsonl'), 'utf8').trim().split('\n').length, 4);
});

test('修改失败时恢复原规则', async (t) => {
  const { fw, state } = await setup(t);
  await fw.list();
  const rules = async () => (await fw.driver.forwards()).list.sort((a, b) => a.from - b.from);
  const before = await rules();
  state.failAdds = 3;
  await assert.rejects(fw.put('tcp-8443', input({ external: '8443' })), /已恢复原规则：.*模拟的参数错误/);
  assert.deepStrictEqual(await rules(), before);
  // 换端口时先建新的，失败则旧规则从未被删
  state.failAdds = 1;
  await assert.rejects(fw.put('tcp-8443', input({ external: '9999' })), /模拟的参数错误/);
  assert.strictEqual(state.forwards.length, 3);
  // 始终无法恢复时，把原规则内容告诉用户
  state.failAdds = 99;
  await assert.rejects(fw.put('tcp-8443', input({ external: '8443' })), /请手动重建：网页（TCP 8443 → 192\.168\.31\.13:443）/);
});

test('输入校验与冲突', async (t) => {
  const { fw, state } = await setup(t);
  for (const [o, why] of [
    [{ name: '' }, /名称/], [{ proto: 'x' }, /协议/], [{ external: '0' }, /1-65535/], [{ external: '70000' }, /1-65535/], [{ external: '20-10' }, /不能小于/],
    [{ external: '1-2-3' }, /端口段/], [{ ip: '10.0.0.1' }, /开头/], [{ ip: '192.168.31.1' }, /路由器自己/], [{ port: 'abc' }, /内部端口/],
    [{ external: '6885', proto: 'udp' }, /冲突：BT/], [{ external: '25000-26000' }, /冲突：我的世界/],
  ]) await assert.rejects(fw.put('', input(o)), why);
  await assert.rejects(fw.put('tcp-1', input()), /已不存在/);
  await assert.rejects(fw.remove(''), /已不存在/);
  assert.strictEqual(state.forwards.length, 3);
  // 协议不同则不冲突
  assert.ok(by(await fw.put('', input({ external: '8443', proto: 'udp' })), 'udp-8443'));
  await fw.remove('udp-8443');
  assert.ok(state.forwards.some((r) => r.srcport === 8443));
});

test('绝不向路由器发送会清空全部规则的删除请求', async (t) => {
  const { fw, state } = await setup(t);
  for (const from of [0, NaN, undefined, null, '8443']) await assert.rejects(fw.driver.removeForward({ proto: 'tcp', from }), /已取消删除/);
  assert.strictEqual(state.forwards.length, 3);
});

test('识别在小米后台做的改动，删除重建后保留分组', async (t) => {
  const { fw, state } = await setup(t);
  await fw.list();
  await fw.put('tcp-8443', input({ name: '网页', external: '8443', ip: '192.168.31.13', port: '443', group: '家里' }));
  state.forwards.push({ name: '外部新建', proto: 1, srcport: 7000, destip: '192.168.31.9', destport: '7000', ftype: 1 });
  assert.ok(by(await fw.list(), 'tcp-7000').created);
  const web = state.forwards.find((r) => r.srcport === 8443);
  state.forwards = state.forwards.filter((r) => r !== web);
  assert.ok(!by(await fw.list(), 'tcp-8443'));
  state.forwards.push({ ...web, destip: '192.168.31.20' });
  const back = by(await fw.list(), 'tcp-8443');
  assert.ok(back.group === '家里' && back.updated && back.ip === '192.168.31.20');
});

test('新旧固件的接口路径都能识别，两者都没有时说明原因', async (t) => {
  for (const forwardApi of ['xqsystem', 'xqnetwork']) {
    const { fw } = await setup(t, { forwardApi });
    await fw.put('', input({ external: '9200-9210' }));
    await fw.put('tcp-9200', input({ external: '9200' }));
    assert.strictEqual((await fw.remove('tcp-9200')).list.length, 3);
    assert.strictEqual(fw.driver.forwardApi, forwardApi);
  }
  const { fw } = await setup(t, { forwardApi: 'none' });
  await assert.rejects(fw.list(), /没有端口转发接口/);
});
