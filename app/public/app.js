'use strict';
const $ = (id) => document.getElementById(id);
const REFRESH = { '5m': 0, '1h': 10e3, '24h': 60e3, '7d': 300e3 };
const RANGE_TEXT = { '5m': '最近 5 分钟', '1h': '最近 1 小时', '24h': '最近 24 小时', '7d': '最近 7 天' };
const STATE_TEXT = { setup: '等待登录', connecting: '正在连接路由器', ok: '已连接', offline: '连接中断', rejected: '密码失效' };
const pref = (k, d, allowed) => { const v = localStorage.getItem('ffb.' + k); return allowed.includes(v) ? v : d; };
const ui = {
  range: pref('range', '5m', Object.keys(REFRESH)),
  unit: pref('unit', 'byte', ['byte', 'bit']),
  view: pref('view', 'chart', ['chart', 'table']),
  sort: pref('sort', 'traffic', ['traffic', 'name']),
  tab: pref('tab', 'traffic', ['traffic', 'forward']),
  offline: pref('offline', '0', ['0', '1']),
};
let state = null;
let history = null;
let historyAt = 0;
let timer = 0;
let epoch = 0;

/* ---------- 格式 ---------- */
function scale(bytesPerSec) {
  const bit = ui.unit === 'bit';
  const base = bit ? 1000 : 1024;
  const units = bit ? ['bps', 'Kbps', 'Mbps', 'Gbps'] : ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let v = bytesPerSec * (bit ? 8 : 1);
  let i = 0;
  while (v >= base && i < 3) { v /= base; i++; }
  return { factor: (bit ? 8 : 1) / base ** i, unit: units[i] };
}
const digits = (v) => (v >= 100 || Number.isInteger(v) ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));
function speed(v) {
  if (v === null || v === undefined) return '无数据';
  const s = scale(v);
  return `${digits(v * s.factor)} ${s.unit}`;
}
function size(v) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (v >= 1024 && i < 4) { v /= 1024; i++; }
  return `${digits(v)} ${units[i]}`;
}
const p2 = (n) => String(n).padStart(2, '0');
function clock(t, mode) {
  const d = new Date(t);
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  if (mode === 'day') return `${d.getMonth() + 1}/${d.getDate()}`;
  if (mode === 'full') return ui.range === '5m' ? `${hm}:${p2(d.getSeconds())}` : ui.range === '1h' ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  return hm;
}

/* ---------- 图表 ---------- */
const NS = 'http://www.w3.org/2000/svg';
function svg(parent, tag, attrs, text) {
  const el = document.createElementNS(NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  if (text !== undefined) el.textContent = text;
  parent.append(el);
  return el;
}
function yTicks(max, target) {
  const s = scale(max);
  const top = Math.max(max * s.factor, 1);
  const rough = top / target;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((x) => x >= rough);
  const count = Math.ceil(top / step - 1e-9);
  const list = [];
  for (let i = 0; i <= count; i++) list.push(i * step);
  return { max: (count * step) / s.factor, unit: s.unit, list: list.map((v) => ({ v: v / s.factor, label: String(+v.toFixed(2)) })) };
}
function xTicks(from, to, width) {
  const M = 60e3;
  const H = 60 * M;
  const step = [M, 2 * M, 5 * M, 10 * M, 20 * M, 30 * M, H, 2 * H, 4 * H, 6 * H, 12 * H, 24 * H, 48 * H, 96 * H].find((s) => (to - from) / s <= width / 62) || 96 * H;
  const tz = new Date(to).getTimezoneOffset() * M;
  const list = [];
  for (let t = Math.ceil((from - tz) / step) * step + tz; t <= to; t += step) list.push({ t, label: clock(t, step >= 24 * H ? 'day' : 'hm') });
  return list;
}
function drawChart(box, h, series, height, label) {
  const width = Math.max(200, box.clientWidth);
  const pad = { l: 40, r: 10, t: 20, b: 20 };
  const max = Math.max(0, ...series.d, ...series.u);
  const y = yTicks(max, height > 150 ? 4 : 2);
  const X = (t) => pad.l + ((t - h.from) / (h.to - h.from)) * (width - pad.l - pad.r);
  const Y = (v) => height - pad.b - (v / y.max) * (height - pad.t - pad.b);
  const root = document.createElementNS(NS, 'svg');
  root.setAttribute('viewBox', `0 0 ${width} ${height}`);
  root.setAttribute('height', height);
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', `${label}，${RANGE_TEXT[ui.range]}流量曲线，峰值 ${speed(max)}`);
  svg(root, 'text', { x: 0, y: 11 }, y.unit);
  for (const k of y.list) {
    const yy = Math.round(Y(k.v));
    svg(root, 'line', { class: 'grid', x1: pad.l, x2: width - pad.r, y1: yy, y2: yy });
    svg(root, 'text', { x: pad.l - 6, y: yy + 4, 'text-anchor': 'end' }, k.label);
  }
  for (const k of xTicks(h.from, h.to, width - pad.l - pad.r)) {
    const x = X(k.t);
    if (x > pad.l + 12 && x < width - 16) svg(root, 'text', { x, y: height - 4, 'text-anchor': 'middle' }, k.label);
  }
  for (const [key, cls] of [['u', 'up'], ['d', 'down']]) {
    let path = '';
    let last = null;
    h.t.forEach((t, i) => {
      const v = series[key][i];
      if (v === null) { last = null; return; }
      const joined = last !== null && t - last <= h.gap;
      // 单独的点也要可见：画一段零长度线，由圆头线帽呈现
      path += `${joined ? 'L' : 'M'}${X(t).toFixed(1)} ${Y(v).toFixed(1)}${joined ? '' : 'h0'}`;
      last = t;
    });
    if (path) svg(root, 'path', { class: `ln ${cls}`, d: path });
  }
  const layer = svg(root, 'g', {});
  box.replaceChildren(root);
  box.chart = { h, series, X, Y, width, height, pad, layer };
  if (hover && hover.box === box) showHover();
}

let hover = null;
function showHover() {
  const { box, x: px, y: py } = hover;
  const c = box.chart;
  const rect = box.getBoundingClientRect();
  const t = c.h.from + ((px - rect.left - c.pad.l) / (c.width - c.pad.l - c.pad.r)) * (c.h.to - c.h.from);
  let best = -1;
  c.h.t.forEach((v, i) => {
    if ((c.series.d[i] !== null || c.series.u[i] !== null) && (best < 0 || Math.abs(v - t) < Math.abs(c.h.t[best] - t))) best = i;
  });
  c.layer.replaceChildren();
  const tip = $('tip');
  if (best < 0) { tip.hidden = true; return; }
  const x = c.X(c.h.t[best]);
  svg(c.layer, 'line', { class: 'cross', x1: x, x2: x, y1: c.pad.t, y2: c.height - c.pad.b });
  tip.replaceChildren(el('div', 'muted', clock(c.h.t[best], 'full')));
  for (const [key, cls, name] of [['d', 'down', '下行'], ['u', 'up', '上行']]) {
    const v = c.series[key][best];
    if (v !== null) svg(c.layer, 'circle', { class: `dot ${cls}`, cx: x, cy: c.Y(v), r: 4 });
    const row = el('div');
    row.append(el('i', cls), `${name} `, el('b', '', speed(v)));
    tip.append(row);
  }
  tip.hidden = false;
  const w = tip.offsetWidth;
  tip.style.left = `${px + 14 + w > innerWidth ? px - w - 14 : px + 14}px`;
  tip.style.top = `${Math.max(4, Math.min(py + 14, innerHeight - tip.offsetHeight - 4))}px`;
}
function clearHover() {
  if (hover) hover.box.chart.layer.replaceChildren();
  hover = null;
  $('tip').hidden = true;
}
function watch(box) {
  const move = (e) => {
    if (!box.chart) return;
    if (hover && hover.box !== box) clearHover();
    hover = { box, x: e.clientX, y: e.clientY };
    showHover();
  };
  box.addEventListener('pointermove', move);
  box.addEventListener('pointerdown', move);
  box.addEventListener('pointerleave', clearHover);
}

/* ---------- 页面 ---------- */
function el(tag, cls = '', text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
const cards = new Map();
function editButton(mac) {
  const b = el('button', 'link', '编辑');
  b.type = 'button';
  b.dataset.mac = mac;
  b.addEventListener('click', () => openEdit(mac));
  return b;
}
function card(mac) {
  let c = cards.get(mac);
  if (c) return c;
  const root = el('article', 'card');
  const title = el('div', 'title');
  c = { root, name: el('h3'), meta: el('span', 'meta'), edit: editButton(mac), original: el('div', 'original'), now: el('div', 'now'), box: el('div', 'chart') };
  title.append(c.name, c.meta, c.edit);
  root.append(title, c.original, c.now, c.box);
  watch(c.box);
  cards.set(mac, c);
  return c;
}
const stats = (list) => {
  const v = list.filter((x) => x !== null);
  return v.length ? { avg: v.reduce((a, b) => a + b, 0) / v.length, sum: v.reduce((a, b) => a + b, 0), max: Math.max(...v) } : { avg: null, sum: 0, max: null };
};

const fixedText = (x) => (!x.bound ? '' : x.bound === x.ip ? '（固定）' : `（待改为 ${x.bound}）`);

function deviceList() {
  const live = new Map((state.state === 'ok' && state.latest ? state.latest.devices : []).map((d) => [d.mac, d]));
  const macs = new Set([...live.keys(), ...Object.keys(history.dev)]);
  const blank = history.t.map(() => null);
  const list = [...macs].map((mac) => {
    const now = live.get(mac);
    const past = history.dev[mac] || { d: blank, u: blank, info: null };
    const info = now || past.info || {};
    const d = stats(past.d);
    const u = stats(past.u);
    const original = info.name || mac;
    const alias = state.aliases[mac];
    const bound = (state.bindings || {})[mac] || '';
    return { mac, now, d, u, series: past, original, name: alias || original, renamed: !!alias && alias !== original, bound, ip: info.ip || '', link: info.link || '', weight: d.sum + u.sum };
  }).filter((x) => x.now || ui.offline === '1');
  const byName = (a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.mac.localeCompare(b.mac);
  return list.sort((a, b) => !!b.now - !!a.now || (ui.sort === 'traffic' && b.weight - a.weight) || byName(a, b));
}

function renderState() {
  const s = $('status');
  s.className = state.state === 'ok' ? 'ok' : state.state === 'connecting' ? '' : 'bad';
  s.textContent = `${state.router} ${STATE_TEXT[state.state]}${state.message ? '：' + state.message : ''}`;
  const live = state.state === 'ok' ? state.latest : null;
  $('total-title').textContent = live && live.wanIsSum ? '总流量（各设备之和）' : '总流量';
  $('wan-down').textContent = live ? speed(live.wan.down) : '–';
  $('wan-up').textContent = live ? speed(live.wan.up) : '–';
  $('day-down').textContent = size(state.today.down);
  $('day-up').textContent = size(state.today.up);
  $('online').textContent = live ? `${live.devices.length} 台` : '–';
}

function remaining(ms) {
  const min = Math.max(1, Math.ceil(ms / 60e3));
  const [d, h, m] = [Math.floor(min / 1440), Math.floor(min / 60) % 24, min % 60];
  if (d) return `${d} 天${h ? ` ${h} 小时` : ''}`;
  if (h) return `${h} 小时${m ? ` ${m} 分钟` : ''}`;
  return `${m} 分钟`;
}
function renderSession() {
  const s = state.session;
  const until = (t) => `${stamp(t)}（剩余 ${remaining(t - state.now)}）`;
  const set = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
  set('session-ip', `当前 IP：${s.ip}`);
  set('session-login', `此浏览器自动登录至：${until(s.expires)}`);
  set('session-trust', s.trustedUntil ? `此 IP 免密至：${until(s.trustedUntil)}`
    : s.trustIpHours ? '此 IP 免密：未生效，下次用密码登录后开始计时' : '此 IP 免密：已关闭');
}
function render() {
  if (!state || !history) return;
  renderState();
  renderSession();
  if (ui.tab !== 'traffic') return;
  drawChart($('total-chart'), history, history.wan, 260, '总流量');
  const list = deviceList();
  const table = ui.view === 'table';
  $('cards').hidden = table;
  $('table-wrap').hidden = !table || !list.length;
  $('empty').hidden = list.length > 0;
  $('empty').textContent = state.state === 'ok' ? '当前没有在线设备。' : '连接路由器后，这里会显示在线设备。';
  if (table) {
    const focused = $('rows').contains(document.activeElement) ? document.activeElement.dataset.mac : null;
    $('rows').replaceChildren(...list.map((x) => {
      const tr = el('tr');
      const name = el('td', '', x.name);
      if (x.renamed) name.append(el('div', 'original', `原名 ${x.original}`));
      tr.append(name, el('td', '', x.ip + fixedText(x)), el('td', '', x.now ? x.link : '离线'),
        ...[x.now ? speed(x.now.down) : '–', x.now ? speed(x.now.up) : '–', speed(x.d.avg), speed(x.u.avg), speed(x.d.max), speed(x.u.max)].map((v) => el('td', 'n', v)));
      const last = el('td', 'n');
      last.append(editButton(x.mac));
      tr.append(last);
      return tr;
    }));
    if (focused) [...$('rows').querySelectorAll('button')].find((b) => b.dataset.mac === focused)?.focus();
    return;
  }
  const shown = list.map((x) => {
    const c = card(x.mac);
    c.root.classList.toggle('off', !x.now);
    c.name.textContent = x.name;
    c.name.title = `${x.name}（${x.mac}）`;
    c.original.textContent = x.renamed ? `原名 ${x.original}` : '';
    c.original.hidden = !x.renamed;
    c.edit.setAttribute('aria-label', `编辑 ${x.name}`);
    c.meta.textContent = [x.now ? x.link : '离线', x.ip].filter(Boolean).join(' · ') + fixedText(x);
    const part = (cls, name, v) => { const n = el('span'); n.append(el('i', cls), `${name} ${v}`); return n; };
    c.now.replaceChildren(part('down', '下行', x.now ? speed(x.now.down) : '–'), part('up', '上行', x.now ? speed(x.now.up) : '–'));
    return c;
  });
  const roots = shown.map((c) => c.root);
  const box = $('cards');
  // 只在顺序或成员变化时才改动 DOM，避免悬停状态丢失
  if (roots.length !== box.children.length || roots.some((r, i) => box.children[i] !== r)) box.replaceChildren(...roots);
  list.forEach((x, i) => drawChart(shown[i].box, history, x.series, 130, x.name));
}

/* ---------- 编辑设备 ---------- */
let editing = null;
function fillEdit(resetInputs) {
  const info = (state.latest && state.latest.devices.find((d) => d.mac === editing)) || (history.dev[editing] || {}).info || {};
  const original = info.name || editing;
  const bound = (state.bindings || {})[editing] || '';
  $('edit-title').textContent = state.aliases[editing] || original;
  $('edit-info').textContent = `原名 ${original} · ${editing} · 当前 IP ${info.ip || '未知'}`;
  $('alias').placeholder = original;
  $('alias-reset').disabled = !state.aliases[editing];
  $('unbind').disabled = !bound;
  $('bind-state').textContent = !state.bindings ? '暂时读不到路由器的绑定信息。' : bound ? `已绑定 ${bound}。` : '还没有绑定。';
  if (resetInputs) {
    $('alias').value = state.aliases[editing] || '';
    $('bind-ip').value = bound || info.ip || '';
  }
}
function openEdit(mac) {
  editing = mac;
  fillEdit(true);
  $('edit-message').textContent = '';
  $('edit').showModal();
}
async function submitEdit(path, body, done) {
  const mac = editing;
  const message = $('edit-message');
  const buttons = [...$('edit').querySelectorAll('form button')];
  buttons.forEach((b) => { b.disabled = true; });
  message.className = 'muted';
  message.textContent = '正在保存...';
  let error = '';
  try {
    await api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mac, ...body }) });
  } catch (e) {
    error = e.status ? e.message : '无法连接面板服务';
  }
  await refresh();
  buttons.forEach((b) => { b.disabled = false; });
  if (!state || !history || editing !== mac) return;
  fillEdit(!error);
  message.className = error ? 'error' : 'muted';
  message.textContent = error || done;
}
$('rename-form').addEventListener('submit', (e) => { e.preventDefault(); submitEdit('rename', { alias: $('alias').value }, '名称已保存'); });
$('alias-reset').addEventListener('click', () => submitEdit('rename', { alias: '' }, '已恢复原名'));
$('bind-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const ip = $('bind-ip').value.trim();
  if (!ip) { $('edit-message').className = 'error'; $('edit-message').textContent = '请输入 IP 地址'; return; }
  submitEdit('bind', { ip }, `已绑定 ${ip}，设备重新连接后生效`);
});
$('unbind').addEventListener('click', () => submitEdit('bind', { ip: '' }, '已解除绑定'));
$('edit-close').addEventListener('click', () => $('edit').close());

async function api(path, options) {
  const res = await fetch(`api/${path}`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `请求失败（HTTP ${res.status}）`), { status: res.status });
  return data;
}
function showLogin(message = '') {
  epoch++;
  clearTimeout(timer);
  clearHover();
  $('edit').close();
  $('fw-dialog').close();
  fw.data = null;
  $('board').hidden = true;
  $('login').hidden = false;
  $('login-error').textContent = message;
  $('password').focus();
}

async function refresh() {
  clearTimeout(timer);
  const mine = ++epoch;
  const range = ui.range;
  try {
    const nextState = await api('state');
    let nextHistory = history;
    if (!history || history.range !== range || Date.now() - historyAt >= REFRESH[range]) {
      nextHistory = { ...await api(`history?range=${range}`), range };
    }
    if (mine !== epoch) return;
    if (nextHistory !== history) historyAt = Date.now();
    state = nextState;
    history = nextHistory;
    if (state.state === 'rejected') return showLogin('路由器管理密码已更改，请用新密码重新登录');
    $('login').hidden = true;
    $('board').hidden = false;
    render();
    if (ui.tab === 'forward' && !fw.data && !fw.error) loadForwards();
  } catch (e) {
    if (mine !== epoch) return;
    if (e.status === 401) return showLogin();
    $('login').hidden = !!state;
    $('board').hidden = !state;
    if (state) {
      $('status').className = 'bad';
      $('status').textContent = '无法连接面板服务，正在重试';
    } else {
      $('login-error').textContent = '无法连接面板服务，正在重试';
    }
  }
  timer = setTimeout(refresh, (state ? state.sampleSeconds : 3) * 1000);
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = e.target.querySelector('button');
  button.disabled = true;
  $('login-error').textContent = '';
  try {
    await api('login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('password').value }) });
    $('password').value = '';
    history = null;
    refresh();
  } catch (err) {
    $('login-error').textContent = err.status ? err.message : '无法连接面板服务';
  } finally {
    button.disabled = false;
  }
});
$('logout').addEventListener('click', async () => {
  await api('logout', { method: 'POST' }).catch(() => {});
  state = null;
  history = null;
  showLogin();
});

function showTab() {
  clearHover();
  $('tab-traffic').hidden = ui.tab !== 'traffic';
  $('tab-forward').hidden = ui.tab !== 'forward';
  if (ui.tab === 'forward' && state) { renderForwards(); loadForwards(); } else render();
}
function save(key, value) {
  ui[key] = value;
  localStorage.setItem('ffb.' + key, value);
}
for (const key of ['range', 'unit', 'view', 'tab']) {
  const group = $(key);
  const mark = () => { for (const b of group.children) b.setAttribute('aria-pressed', String(b.dataset.v === ui[key])); };
  mark();
  group.addEventListener('click', (e) => {
    if (!e.target.dataset.v) return;
    save(key, e.target.dataset.v);
    mark();
    if (key === 'tab') showTab();
    else if (key === 'range') refresh();
    else render();
  });
}
$('sort').value = ui.sort;
$('sort').addEventListener('change', (e) => { save('sort', e.target.value); render(); });
$('offline').checked = ui.offline === '1';
$('offline').addEventListener('change', (e) => { save('offline', e.target.checked ? '1' : '0'); render(); });
let resizing = 0;
addEventListener('resize', () => { cancelAnimationFrame(resizing); resizing = requestAnimationFrame(() => { if (!$('board').hidden) render(); }); });
watch($('total-chart'));
// 等 forwards.js 加载后再启动
addEventListener('DOMContentLoaded', () => { showTab(); refresh(); });
