'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// 全部配置项：[字段, 默认值, 说明]。顺序就是 config.json 里的顺序
const FIELDS = [
  ['port', 40073, '访问端口，1-65535'],
  ['listen', '0.0.0.0', '在哪些 IP 上开放端口，0.0.0.0 为全部；多个写成 ["192.168.31.100", "127.0.0.1"]'],
  ['https.certFile', '', '自己的 PEM 证书文件，留空用自签名证书'],
  ['https.keyFile', '', '自己的 PEM 私钥文件，与 certFile 同时填写'],
  ['router.driver', 'xiaomi', '路由器类型'],
  ['router.host', '192.168.31.1', '路由器地址'],
  ['update.mirror', '', 'GitHub 下载加速地址前缀，https:// 开头，例如 https://gh-proxy.com/'],
  ['browserDays', 30, '用密码登录后，这个浏览器自动登录的天数，1-365'],
  ['trustIpHours', 0, '用密码登录后，同一 IP 免密的小时数，0-720，0 为关闭'],
  ['sampleSeconds', 3, '采样间隔秒数，2-60'],
  ['keepDays', 7, '历史保留天数，1-60'],
];
const DEFAULT = Object.fromEntries(FIELDS);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function fail(msg) {
  throw new Error(`config.json 配置有误：${msg}`);
}

function int(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) fail(`${name} 必须是 ${min}-${max} 的整数`);
  return value;
}

// 可以写一个 IP，也可以写多个：["192.168.31.100", "127.0.0.1"]
function addresses(value) {
  const list = [...new Set((Array.isArray(value) ? value : [value]).map((v) => String(v).trim()))];
  if (!list.length) fail('listen 不能为空');
  for (const ip of list) if (!net.isIP(ip)) fail(`listen 中的 "${ip}" 不是有效的 IP 地址`);
  const all = list.find((ip) => ip === '0.0.0.0' || ip === '::');
  return all ? [all] : list;
}

function mirror(value) {
  if (!value) return '';
  if (!/^https:\/\/[^\s]+$/.test(value)) fail('update.mirror 必须以 https:// 开头');
  return value.replace(/\/*$/, '/');
}

const configFile = () => process.env.FFB_CONFIG || path.join(ROOT, 'config.json');
// 记事本可能会写入 BOM
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

// 更新不会替换 config.json，所以启动时把缺少的配置项按默认值补进去。已有的值和其他字段不动
function fill(file = configFile()) {
  const raw = fs.existsSync(file) ? read(file) : {};
  const out = {};
  const added = [];
  for (const [name, value] of FIELDS) {
    const [key, sub] = name.split('.');
    if (!sub) {
      out[key] = raw[key] ?? value;
      if (raw[key] == null) added.push(name);
    } else {
      out[key] = out[key] || (isObject(raw[key]) ? { ...raw[key] } : {});
      if (out[key][sub] == null) { out[key][sub] = value; added.push(name); }
    }
  }
  if (!added.length) return added;
  for (const key of Object.keys(raw)) if (!(key in out)) out[key] = raw[key];
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return added;
}

function describe(file = configFile()) {
  const raw = fs.existsSync(file) ? read(file) : {};
  return FIELDS.map(([name, value, about]) => {
    const now = name.split('.').reduce((o, k) => (o == null ? o : o[k]), raw) ?? value;
    return `${name} = ${JSON.stringify(now)} - ${about}（默认 ${JSON.stringify(value)}）`;
  });
}

function load(file = configFile()) {
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      raw = read(file);
    } catch (e) {
      fail(`不是有效的 JSON（${e.message}）`);
    }
  }
  const https = raw.https || {};
  const router = raw.router || {};
  if (!!https.certFile !== !!https.keyFile) fail('https.certFile 和 https.keyFile 必须同时填写');
  return {
    port: int(raw.port ?? 40073, 'port', 1, 65535),
    listen: addresses(raw.listen || '0.0.0.0'),
    certFile: https.certFile ? path.resolve(ROOT, https.certFile) : '',
    keyFile: https.keyFile ? path.resolve(ROOT, https.keyFile) : '',
    router: { ...router, driver: String(router.driver || 'xiaomi'), host: String(router.host || '192.168.31.1') },
    sampleSeconds: int(raw.sampleSeconds ?? 3, 'sampleSeconds', 2, 60),
    keepDays: int(raw.keepDays ?? 7, 'keepDays', 1, 60),
    trustIpHours: int(raw.trustIpHours ?? DEFAULT.trustIpHours, 'trustIpHours', 0, 720),
    browserDays: int(raw.browserDays ?? DEFAULT.browserDays, 'browserDays', 1, 365),
    updateMirror: mirror((raw.update || {}).mirror),
    dataDir: process.env.FFB_DATA || path.join(ROOT, 'data'),
  };
}

module.exports = { load, fill, describe, FIELDS };
