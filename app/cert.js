'use strict';
// 用 Node 自带的 crypto 生成自签名证书（X.509 v3 / DER），不依赖 openssl 或第三方库。
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const VALID_DAYS = 800;
const RENEW_BEFORE = 30 * 86400e3;

function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  let len;
  if (body.length < 128) {
    len = Buffer.from([body.length]);
  } else {
    let hex = body.length.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    const bytes = Buffer.from(hex, 'hex');
    len = Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
const seq = (...p) => tlv(0x30, ...p);
const octets = (b) => tlv(0x04, b);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

function oid(str) {
  const n = str.split('.').map(Number);
  const out = [n[0] * 40 + n[1]];
  for (const v of n.slice(2)) {
    const chunk = [v & 0x7f];
    for (let x = v >> 7; x > 0; x >>= 7) chunk.unshift((x & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

function utcTime(d) {
  return tlv(0x17, Buffer.from(d.toISOString().replace(/^\d\d|[-:T]|\.\d+/g, '')));
}

function ipBytes(ip) {
  return Buffer.from(ip.split('.').map(Number));
}

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && !i.internal && net.isIPv4(i.address))
    .map((i) => i.address);
}

function createSelfSigned(now = new Date()) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const algorithm = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const name = seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from('FlowFlowBoard')))));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const altNames = seq(
    tlv(0x82, Buffer.from('localhost')),
    ...['127.0.0.1', ...lanAddresses()].map((ip) => tlv(0x87, ipBytes(ip))),
  );
  const extensions = tlv(0xa3, seq(
    seq(oid('2.5.29.19'), TRUE, octets(seq())),
    seq(oid('2.5.29.15'), TRUE, octets(tlv(0x03, Buffer.from([0x05, 0xa0])))),
    seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1')))),
    seq(oid('2.5.29.17'), octets(altNames)),
  ));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    algorithm,
    name,
    seq(utcTime(new Date(now - 86400e3)), utcTime(new Date(+now + VALID_DAYS * 86400e3))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, algorithm, tlv(0x03, Buffer.from([0]), signature));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function loadOrCreate(cfg) {
  if (cfg.certFile) {
    return { cert: fs.readFileSync(cfg.certFile), key: fs.readFileSync(cfg.keyFile), created: false };
  }
  const certPath = path.join(cfg.dataDir, 'cert.pem');
  const keyPath = path.join(cfg.dataDir, 'key.pem');
  try {
    const cert = fs.readFileSync(certPath);
    const key = fs.readFileSync(keyPath);
    const x509 = new crypto.X509Certificate(cert);
    if (Date.parse(x509.validTo) - Date.now() > RENEW_BEFORE && x509.checkPrivateKey(crypto.createPrivateKey(key))) {
      return { cert, key, created: false };
    }
  } catch { /* 不存在或已损坏，重新生成 */ }
  const pair = createSelfSigned();
  fs.writeFileSync(certPath, pair.cert);
  fs.writeFileSync(keyPath, pair.key, { mode: 0o600 });
  return { ...pair, created: true };
}

module.exports = { loadOrCreate, createSelfSigned, lanAddresses };
