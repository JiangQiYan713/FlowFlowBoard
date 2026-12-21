'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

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

function load(file = process.env.FFB_CONFIG || path.join(ROOT, 'config.json')) {
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      // 记事本可能会写入 BOM
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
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
    trustIpHours: int(raw.trustIpHours ?? 24, 'trustIpHours', 0, 720),
    updateMirror: mirror((raw.update || {}).mirror),
    dataDir: process.env.FFB_DATA || path.join(ROOT, 'data'),
  };
}

module.exports = { load };
