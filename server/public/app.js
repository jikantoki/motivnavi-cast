'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
let S = null; // 最新の状態
let selectedSerial = '';

// ---------- 通信 ----------
async function api(path, body) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Motivnavi-Cast': '1' },
      body: JSON.stringify(body || {})
    });
    const json = await res.json();
    if (!json.ok && json.error) toast(json.error, true);
    else if (json.message) toast(json.message);
    return json;
  } catch (e) {
    toast('通信エラー: ' + e.message, true);
    return { ok: false };
  }
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    $('#offline').classList.add('hidden');
    S = JSON.parse(e.data);
    render();
    checkWelcome();
  });
  es.addEventListener('log', (e) => appendLog(JSON.parse(e.data)));
  es.onerror = () => {
    $('#offline').classList.remove('hidden');
  };
}

let toastTimer = null;
function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', !!isErr);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 4000);
}

// ---------- タブ ----------
function switchTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + name));
}
for (const tab of $$('.tab')) tab.addEventListener('click', () => switchTab(tab.dataset.tab));

// ---------- ようこそ画面 ----------
let welcomeChecked = false;
function openWelcome() {
  $('#welcome').classList.remove('hidden');
  $('#welcome .welcome-box').scrollTop = 0;
}
function closeWelcome(tab) {
  $('#welcome').classList.add('hidden');
  if (tab) switchTab(tab);
  // 一度閉じたら次回から自動では出さない
  if (S && !S.config.welcomeSeen) api('/api/welcome/seen');
}
/** 初回起動（まだ一度も閉じていない）ならようこそ画面を出す */
function checkWelcome() {
  if (welcomeChecked || !S) return;
  welcomeChecked = true;
  if (!S.config.welcomeSeen) openWelcome();
}
$('#helpBtn').addEventListener('click', openWelcome);
$('#welcomeClose').addEventListener('click', () => closeWelcome());
$$('[data-welcome-go]').forEach((b) => b.addEventListener('click', () => closeWelcome(b.dataset.welcomeGo)));
$('#welcome').addEventListener('click', (e) => {
  if (e.target.id === 'welcome') closeWelcome();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#welcome').classList.contains('hidden')) closeWelcome();
});

// ---------- 設定フォーム（data-cfg） ----------
function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o ? o[k] : undefined), obj);
}
function patchFor(path, value) {
  const keys = path.split('.');
  const root = {};
  let cur = root;
  keys.forEach((k, i) => {
    if (i === keys.length - 1) cur[k] = value;
    else cur = cur[k] = {};
  });
  return root;
}
for (const el of $$('[data-cfg]')) {
  const evt = el.tagName === 'INPUT' && el.type === 'text' ? 'change' : 'change';
  el.addEventListener(evt, () => {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.dataset.type === 'int') v = parseInt(v, 10) || 0;
    else if (el.dataset.type === 'bool') v = v === 'true';
    api('/api/config', patchFor(el.dataset.cfg, v));
  });
}
function syncForm() {
  for (const el of $$('[data-cfg]')) {
    if (document.activeElement === el) continue;
    const v = getPath(S.config, el.dataset.cfg);
    if (el.type === 'checkbox') el.checked = !!v;
    else if (String(el.value) !== String(v ?? '')) el.value = v ?? '';
  }
}

// ---------- 描画 ----------
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function render() {
  if (!S) return;
  syncForm();
  renderNet();
  renderCast();
  renderMirror();
  renderEnv();
}

function renderNet() {
  const n = S.net;
  const b = $('#netBadge');
  const kind = { 'usb-tether': 'USB テザリング', wifi: 'Wi-Fi', wired: '有線', none: '未接続' }[n.kind] || n.kind;
  b.textContent = n.gateway ? `${kind}・スマホ ${n.gateway}` : 'ネットワーク未接続';
  b.classList.toggle('ok', !!n.gateway);
}

function renderCast() {
  const c = S.cast;
  const running = c.status === 'running';
  const dot = $('#castDot');
  dot.className = 'dot ' + (running ? 'ok' : c.status === 'starting' ? 'busy' : c.status === 'error' ? 'err' : '');
  const label = { running: c.senders.length ? '接続中' : '待機中（キャストを受け付けています）', starting: '起動中…', stopped: '停止中', error: 'エラー' }[c.status] || c.status;
  $('#castStatus').textContent = label;
  $('#castName').textContent = running ? `表示名：${S.config.cast.deviceName}` : '';
  $('#castToggle').textContent = running || c.status === 'starting' ? '停止' : '開始';
  $('#castToggle').className = 'btn ' + (running ? 'danger' : 'primary');
  $('#senders').innerHTML = c.senders.map((s) => `<span class="chip">📱 ${esc(s.name)}${s.user ? '（' + esc(s.user) + '）' : ''}</span>`).join('');
  $('#castError').textContent = c.error || '';

  const code = $('#pairCode');
  if (c.pairingStatus === 'ok' && c.pairingCode) {
    code.textContent = c.pairingCode.replace(/(\d{3})(?=\d)/g, '$1 ');
    code.classList.remove('dim');
  } else {
    code.classList.add('dim');
    code.textContent = {
      off: running ? 'テレビコードは無効です（設定で有効化）' : 'キャスト受信が停止中です',
      requesting: 'コードを取得中…',
      error: 'コードを取得できません（ネットワークを確認中、30秒後に再試行）'
    }[c.pairingStatus] || '—';
  }
  $('#pairRefresh').disabled = !running;

  const p = c.player;
  const st = { idle: '待機', playing: '再生中', paused: '一時停止', loading: '読み込み中…', stopped: '停止' }[p.status] || p.status;
  const pill = $('#playerStatus');
  pill.textContent = st;
  pill.className = 'pill ' + p.status;
  $('#npTitle').textContent = p.title || (p.videoId ? `動画 ${p.videoId}` : 'キャストを待っています');
  $('#npPos').textContent = fmtTime(p.position);
  $('#npDur').textContent = fmtTime(p.duration);
  $('#npBar').style.width = p.duration ? `${Math.min(100, (p.position / p.duration) * 100)}%` : '0';
  $('#playPause').textContent = p.status === 'playing' ? '⏸' : '▶';
  const active = ['playing', 'paused', 'loading'].includes(p.status);
  $$('[data-ctl]').forEach((b) => (b.disabled = !active));
  $('#playPause').disabled = !active;
  const fsBtn = $('#castFs');
  fsBtn.disabled = !active;
  fsBtn.classList.toggle('on', !!p.fullscreen);
  fsBtn.title = p.fullscreen ? '全画面を解除' : '全画面表示';
  fsBtn.setAttribute('aria-label', fsBtn.title);
  const speed = Number(p.speed) || 1;
  $$('#speedSeg button').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) === speed));
  $('#speedLabel').textContent = speed === 1 ? '速度' : `速度 ${speed}x`;

  const y = c.ytdlp;
  $('#ytdlpVer').textContent = y.path ? `バージョン ${y.version || '不明'}` : '見つかりません（「最新版に更新」を押してください）';
  $('#ytdlpPath').textContent = y.path || '';
  $('#ytdlpError').textContent = y.error || '';
  $('#ytdlpUpdate').disabled = y.updating;
  $('#ytdlpUpdate').textContent = y.updating ? '更新中…' : '最新版に更新';
}

function renderMirror() {
  const m = S.mirror;
  const mode = S.config.mirror.mode;
  $$('#modeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $$('.mode-usb').forEach((e) => e.classList.toggle('hidden', mode !== 'usb'));
  $$('.mode-wifi').forEach((e) => e.classList.toggle('hidden', mode !== 'wifi'));

  const list = m.devices.filter((d) => d.transport === mode);
  if (!list.some((d) => d.serial === selectedSerial)) {
    const first = list.find((d) => d.state === 'device');
    selectedSerial = first ? first.serial : '';
  }
  const stateLabel = (d) => (d.state === 'device' ? '<span class="tag ok">接続OK</span>' : d.state === 'unauthorized' ? '<span class="tag bad">スマホで許可してください</span>' : `<span class="tag bad">${esc(d.state)}</span>`);
  $('#devices').innerHTML = list.length
    ? list
        .map(
          (d) => `<div class="device ${d.serial === selectedSerial ? 'selected' : ''}" data-serial="${esc(d.serial)}">
            <div>${mode === 'usb' ? '🔌' : '📶'}</div>
            <div class="grow"><div class="name">${esc(d.model || 'Android 端末')}</div><div class="sub">${esc(d.serial)}</div></div>
            ${stateLabel(d)}
            ${mode === 'wifi' ? `<button class="btn ghost" data-disconnect="${esc(d.serial)}">切断</button>` : ''}
          </div>`
        )
        .join('')
    : `<div class="empty">${mode === 'usb' ? 'USB で接続された端末がありません' : 'Wi-Fi で接続された端末がありません。下の方法で接続してください'}</div>`;

  $('#mirrorStart').classList.toggle('hidden', m.running);
  $('#mirrorStop').classList.toggle('hidden', !m.running);
  $('#mirrorFs').classList.toggle('hidden', !m.running);
  $('#mirrorStart').disabled = !selectedSerial || !!m.busy || !m.scrcpy;
  $('#mirrorMsg').textContent = m.busy ? `${m.busy}中…` : m.running ? `ミラーリング中：${m.runningSerial}` : m.lastMessage || '';
  $('#mirrorError').textContent = m.lastError || '';
  $('#scrcpyInfo').textContent = m.scrcpy ? `${m.scrcpyVersion}` : 'scrcpy が見つかりません（sudo apt install scrcpy）';
  ['#wifiConnect', '#tcpipBtn', '#pairBtn'].forEach((id) => ($(id).disabled = !!m.busy));
  $('#tcpipBtn').disabled = !!m.busy || !m.devices.some((d) => d.transport === 'usb' && d.state === 'device');

  const hostEl = $('#wifiHost');
  if (document.activeElement !== hostEl && !hostEl.dataset.touched) hostEl.value = S.config.mirror.wifiHost || '';
  hostEl.placeholder = m.defaultWifiHost ? `自動（${m.defaultWifiHost}）` : '例: 192.168.43.1';
  const portEl = $('#wifiPort');
  if (document.activeElement !== portEl) portEl.value = S.config.mirror.wifiPort;
  $('#gwHint').textContent = S.net.gateway
    ? `テザリング中はスマホの IP ＝ この PC のデフォルトゲートウェイ（${S.net.gateway}）です。空欄ならこれを使います。`
    : 'ネットワークに接続されていません。スマホのテザリングに接続してください。';
}

function renderEnv() {
  const d = S.deps;
  const y = S.cast.ytdlp;
  const rows = [
    ['Motivnavi Cast', S.version],
    ['Node.js', d.node],
    ['mpv', d.mpv],
    ['yt-dlp', y.path ? `${y.version}（${y.path}）` : ''],
    ['adb', d.adb],
    ['scrcpy', S.mirror.scrcpy ? `${S.mirror.scrcpyVersion}（${S.mirror.scrcpy}）` : ''],
    ['ネットワーク', S.net.addresses.map((a) => `${a.iface} ${a.address}`).join(' / ') || '—'],
    ['UI', location.origin]
  ];
  $('#envTable').innerHTML = rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="${v ? '' : 'ng'}">${esc(v || '見つかりません')}</td></tr>`).join('');
  $('#autostart').checked = !!S.autostart;
}

// ---------- ログ ----------
const logEl = $('#log');
function appendLog(line) {
  const atBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 20;
  const t = new Date(line.t).toLocaleTimeString('ja-JP');
  const span = document.createElement('span');
  span.className = line.level === 'error' ? 'error' : line.level === 'warn' ? 'warn' : '';
  span.textContent = `${t} [${line.source}] ${line.text}\n`;
  logEl.appendChild(span);
  while (logEl.childNodes.length > 500) logEl.removeChild(logEl.firstChild);
  if (atBottom) logEl.scrollTop = logEl.scrollHeight;
}
$('#logClear').addEventListener('click', () => (logEl.textContent = ''));

// ---------- 操作 ----------
$('#castToggle').addEventListener('click', () => {
  const running = S && (S.cast.status === 'running' || S.cast.status === 'starting');
  api(running ? '/api/cast/stop' : '/api/cast/start');
});
$('#pairRefresh').addEventListener('click', () => api('/api/cast/pairing/refresh'));
$$('[data-ctl]').forEach((b) => b.addEventListener('click', () => api('/api/cast/control', { action: b.dataset.ctl })));
$$('#speedSeg button').forEach((b) =>
  b.addEventListener('click', () => api('/api/cast/control', { action: 'speed', value: Number(b.dataset.speed) }))
);
$('#castFs').addEventListener('click', () => api('/api/cast/control', { action: 'fullscreen' }));
$('#playPause').addEventListener('click', () => {
  api('/api/cast/control', { action: S.cast.player.status === 'playing' ? 'pause' : 'resume' });
});
$('#ytdlpUpdate').addEventListener('click', async () => {
  const r = await api('/api/cast/ytdlp/update');
  if (r.ok) toast('yt-dlp を更新しました');
});

$$('#modeSeg button').forEach((b) => b.addEventListener('click', () => api('/api/config', { mirror: { mode: b.dataset.mode } })));
$('#devices').addEventListener('click', (e) => {
  const dis = e.target.closest('[data-disconnect]');
  if (dis) {
    e.stopPropagation();
    api('/api/mirror/disconnect', { target: dis.dataset.disconnect });
    return;
  }
  const dev = e.target.closest('.device');
  if (dev) {
    selectedSerial = dev.dataset.serial;
    renderMirror();
  }
});
$('#mirrorStart').addEventListener('click', () => api('/api/mirror/start', { serial: selectedSerial }));
$('#mirrorStop').addEventListener('click', () => api('/api/mirror/stop'));
$('#mirrorFs').addEventListener('click', () => api('/api/mirror/fullscreen'));

$('#wifiHost').addEventListener('input', (e) => (e.target.dataset.touched = '1'));
$('#wifiHost').addEventListener('change', (e) => {
  delete e.target.dataset.touched;
  api('/api/config', { mirror: { wifiHost: e.target.value.trim() } });
});
$('#wifiPort').addEventListener('change', (e) => api('/api/config', { mirror: { wifiPort: parseInt(e.target.value, 10) || 5555 } }));
$('#wifiConnect').addEventListener('click', () => api('/api/mirror/connect', { host: $('#wifiHost').value.trim(), port: $('#wifiPort').value }));
$('#tcpipBtn').addEventListener('click', () => api('/api/mirror/tcpip', { host: $('#wifiHost').value.trim() }));
$('#pairBtn').addEventListener('click', async () => {
  const r = await api('/api/mirror/pair', { hostPort: $('#pairHost').value.trim(), code: $('#pairCodeIn').value.trim() });
  if (r.ok) {
    // 接続用の IP をあらかじめ入れておく（ポートはユーザーが入力）
    const ip = $('#pairHost').value.trim().replace(/:\d+$/, '');
    $('#wifiHost').value = ip;
    $('#wifiPort').focus();
  }
});

$('#autostart').addEventListener('change', (e) => api('/api/autostart', { enabled: e.target.checked }));
$('#quitBtn').addEventListener('click', async () => {
  if (!confirm('Motivnavi Cast を終了しますか？（キャスト受信も止まります）')) return;
  await api('/api/quit');
  document.body.innerHTML = '<div class="offline">Motivnavi Cast を終了しました。このウィンドウは閉じて構いません。</div>';
});

connect();
