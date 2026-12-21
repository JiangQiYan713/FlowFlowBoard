'use strict';
// 端口转发页面。共用 app.js 里的 $、el、api、state、p2
const PROTO = { tcp: 'TCP', udp: 'UDP', both: 'TCP+UDP' };
const fw = { data: null, error: '', loading: false, editing: null, sort: pref('fwsort', 'port', ['name', 'proto', 'port', 'ip', 'created', 'updated']), desc: pref('fwdesc', '0', ['0', '1']) === '1', grouped: pref('fwgroup', '1', ['0', '1']) === '1' };
const stamp = (t) => {
  if (!t) return '未知';
  const d = new Date(t);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
const external = (r) => (r.to > r.from ? `${r.from}-${r.to}` : String(r.from));
const text = (a, b) => a.localeCompare(b, 'zh-CN', { numeric: true });
const SORTS = {
  name: (a, b) => text(a.name, b.name),
  proto: (a, b) => text(a.proto, b.proto),
  port: (a, b) => a.from - b.from,
  ip: (a, b) => text(a.ip, b.ip),
  created: (a, b) => (a.created || 0) - (b.created || 0),
  updated: (a, b) => (a.updated || 0) - (b.updated || 0),
};
function knownDevices() {
  const map = new Map();
  if (!state || !state.latest) return map;
  for (const d of state.latest.devices) if (d.ip) map.set(d.ip, { mac: d.mac, name: state.aliases[d.mac] || d.name });
  return map;
}

function forwardRow(r, devices) {
  const tr = el('tr');
  const target = el('td', '', r.ip);
  const device = devices.get(r.ip);
  const notes = [device && device.name, device && state.bindings && state.bindings[device.mac] !== r.ip && 'IP 未固定'].filter(Boolean);
  if (notes.length) target.append(el('div', 'original', notes.join(' · ')));
  const actions = el('td', 'n');
  for (const [label, run] of [['编辑', () => openForward(r)], ['删除', () => deleteForward(r)]]) {
    const b = el('button', 'link', label);
    b.type = 'button';
    b.setAttribute('aria-label', `${label} ${r.name}`);
    b.addEventListener('click', run);
    actions.append(b, ' ');
  }
  tr.append(el('td', '', r.name), el('td', '', PROTO[r.proto]), el('td', 'n', external(r)), target, el('td', 'n', r.port ? String(r.port) : '同外部'),
    el('td', '', stamp(r.created)), el('td', '', stamp(r.updated)), actions);
  return tr;
}
function renderForwards() {
  const { data } = fw;
  for (const b of $('fw-head').querySelectorAll('button')) {
    const active = b.dataset.sort === fw.sort;
    b.textContent = b.dataset.label + (active ? (fw.desc ? ' ↓' : ' ↑') : '');
    b.closest('th').setAttribute('aria-sort', active ? (fw.desc ? 'descending' : 'ascending') : 'none');
  }
  $('fw-message').className = fw.error ? 'error' : 'muted';
  $('fw-message').textContent = fw.error || (!data ? '正在读取...' : data.dmz ? '路由器开启了 DMZ，端口转发不会生效，也无法新建规则。请先在小米后台关闭 DMZ。' : !data.list.length ? '还没有端口转发规则。' : '');
  $('fw-table').hidden = !data || !data.list.length;
  if (!data) return;
  const devices = knownDevices();
  const list = [...data.list].sort((a, b) => (fw.desc ? -1 : 1) * SORTS[fw.sort](a, b) || a.from - b.from);
  const rows = [];
  if (fw.grouped && list.some((r) => r.group)) {
    const names = [...new Set(list.map((r) => r.group))].sort((a, b) => !a - !b || text(a, b));
    for (const name of names) {
      const members = list.filter((r) => r.group === name);
      const th = el('th', 'group', `${name || '未分组'}（${members.length}）`);
      th.colSpan = 8;
      th.scope = 'rowgroup';
      const tr = el('tr');
      tr.append(th);
      rows.push(tr, ...members.map((r) => forwardRow(r, devices)));
    }
  } else {
    rows.push(...list.map((r) => forwardRow(r, devices)));
  }
  $('fw-rows').replaceChildren(...rows);
}

async function loadForwards() {
  if (fw.loading) return;
  fw.loading = true;
  try {
    fw.data = await api('forwards');
    fw.error = '';
  } catch (e) {
    if (e.status === 401) { showLogin(); return; }
    fw.error = e.status ? e.message : '无法连接面板服务';
  } finally {
    fw.loading = false;
  }
  renderForwards();
}
const postForward = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function syncRange() {
  const range = /\d\s*[-–~]\s*\d/.test($('fw-external').value);
  $('fw-port').disabled = range;
  $('fw-port').placeholder = range ? '端口段内外相同' : '留空则与外部相同';
}
function openForward(r) {
  fw.editing = r ? r.id : '';
  $('fw-title').textContent = r ? '编辑端口转发' : '新建端口转发';
  $('fw-name').value = r ? r.name : '';
  $('fw-group').value = r ? r.group : '';
  $('fw-proto').value = r ? r.proto : 'tcp';
  $('fw-external').value = r ? external(r) : '';
  $('fw-ip').value = r ? r.ip : '';
  $('fw-port').value = r && r.port ? r.port : '';
  $('fw-times').textContent = r ? `创建 ${stamp(r.created)} · 修改 ${stamp(r.updated)}` : '';
  $('fw-error').textContent = '';
  $('fw-groups').replaceChildren(...[...new Set(fw.data ? fw.data.list.map((x) => x.group).filter(Boolean) : [])].map((g) => { const o = el('option'); o.value = g; return o; }));
  $('fw-devices').replaceChildren(...[...knownDevices()].map(([ip, d]) => { const o = el('option', '', d.name); o.value = ip; return o; }));
  syncRange();
  $('fw-dialog').showModal();
}
async function deleteForward(r) {
  if (!confirm(`删除端口转发“${r.name}”（${PROTO[r.proto]} ${external(r)} → ${r.ip}）？`)) return;
  $('fw-message').className = 'muted';
  $('fw-message').textContent = '正在删除...';
  try {
    fw.data = await postForward('forwards/delete', { id: r.id });
    fw.error = '';
    renderForwards();
  } catch (e) {
    await loadForwards();
    fw.error = e.status ? e.message : '无法连接面板服务';
    renderForwards();
  }
}
$('fw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = $('fw-save');
  button.disabled = true;
  $('fw-error').className = 'muted';
  $('fw-error').textContent = '正在写入路由器...';
  try {
    fw.data = await postForward('forwards/save', {
      id: fw.editing, name: $('fw-name').value, group: $('fw-group').value, proto: $('fw-proto').value,
      external: $('fw-external').value, ip: $('fw-ip').value, port: $('fw-port').disabled ? '' : $('fw-port').value,
    });
    fw.error = '';
    renderForwards();
    $('fw-dialog').close();
  } catch (err) {
    $('fw-error').className = 'error';
    $('fw-error').textContent = err.status ? err.message : '无法连接面板服务';
    loadForwards();
  } finally {
    button.disabled = false;
  }
});
$('fw-external').addEventListener('input', syncRange);
$('fw-close').addEventListener('click', () => $('fw-dialog').close());
$('fw-add').addEventListener('click', () => openForward(null));
$('fw-reload').addEventListener('click', loadForwards);
$('fw-grouped').checked = fw.grouped;
$('fw-grouped').addEventListener('change', (e) => { fw.grouped = e.target.checked; localStorage.setItem('ffb.fwgroup', fw.grouped ? '1' : '0'); renderForwards(); });
$('fw-head').addEventListener('click', (e) => {
  const key = e.target.dataset.sort;
  if (!key) return;
  fw.desc = fw.sort === key ? !fw.desc : false;
  fw.sort = key;
  localStorage.setItem('ffb.fwsort', key);
  localStorage.setItem('ffb.fwdesc', fw.desc ? '1' : '0');
  renderForwards();
});
