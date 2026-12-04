import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, mergeConfig } from './lib/config.js';
import { appLog } from './lib/log.js';
import { getNetworkInfo } from './lib/net.js';
import { which } from './lib/proc.js';
import { CastService } from './lib/cast.js';
import { MirrorService } from './lib/mirror.js';
import { isAutostartEnabled, setAutostart } from './lib/autostart.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;

let config = loadConfig();
const log = appLog.scoped('app');

// yt-cast-receiver 用ロガー（Logger インターフェース）
const rlog = appLog.scoped('receiver');
const receiverLogger = { ...rlog, setLevel() {} };

const cast = new CastService(config, appLog.scoped('cast'), receiverLogger);
const mirror = new MirrorService(config, appLog.scoped('mirror'));

let netInfo = getNetworkInfo();
const deps = { mpv: '', node: process.version, adb: '', scrcpy: '' };

function snapshot() {
  return {
    version: VERSION,
    config,
    autostart: isAutostartEnabled(),
    net: netInfo,
    deps,
    cast: cast.state,
    mirror: { ...mirror.state, defaultWifiHost: mirror.defaultWifiHost() }
  };
}

// ---------- SSE ----------
const clients = new Set();
let pushTimer = null;
function schedulePush() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const data = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of clients) res.write(data);
  }, 80);
}
cast.on('change', schedulePush);
mirror.on('change', schedulePush);
appLog.on('line', (line) => {
  const data = `event: log\ndata: ${JSON.stringify(line)}\n\n`;
  for (const res of clients) res.write(data);
});

setInterval(() => {
  const n = getNetworkInfo();
  if (JSON.stringify(n) !== JSON.stringify(netInfo)) {
    if (n.gateway !== netInfo.gateway) log.info(n.gateway ? `ネットワーク: ${n.iface} / スマホ(ゲートウェイ) ${n.gateway}` : 'ネットワーク: 未接続');
    netInfo = n;
    schedulePush();
  }
}, 3000);

setInterval(() => {
  if (clients.size) cast.pollPosition().catch(() => {});
}, 1000);

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

async function updateConfig(patch) {
  const prev = config;
  config = mergeConfig(config, patch);
  // 数値項目の正規化
  config.cast.dialPort = clampInt(config.cast.dialPort, 1024, 65535, 8099);
  config.cast.quality = clampInt(config.cast.quality, 0, 4320, 720);
  config.mirror.wifiPort = clampInt(config.mirror.wifiPort, 1, 65535, 5555);
  config.mirror.maxSize = clampInt(config.mirror.maxSize, 0, 4096, 1280);
  config.mirror.bitrate = clampInt(config.mirror.bitrate, 1, 64, 4);
  config.mirror.maxFps = clampInt(config.mirror.maxFps, 0, 240, 30);
  if (!['usb', 'wifi'].includes(config.mirror.mode)) config.mirror.mode = 'usb';
  saveConfig(config);
  mirror.applyConfig(config);
  await cast.applyConfig(config, prev);
  schedulePush();
}

function clampInt(v, min, max, def) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

const routes = {
  'GET /api/ping': async () => ({ ok: true, app: 'motivnavi-cast', version: VERSION }),
  'GET /api/state': async () => snapshot(),
  'POST /api/config': async (b) => {
    await updateConfig(b || {});
    return { ok: true };
  },
  'POST /api/welcome/seen': async () => {
    // 設定の再適用（キャスト受信の再起動など）は不要なので updateConfig を通さない
    config.welcomeSeen = true;
    saveConfig(config);
    schedulePush();
    return { ok: true };
  },
  'POST /api/autostart': async (b) => {
    setAutostart(!!b.enabled);
    schedulePush();
    return { ok: true };
  },
  'POST /api/cast/start': async () => {
    await updateConfig({ cast: { enabled: true } });
    return { ok: true };
  },
  'POST /api/cast/stop': async () => {
    await updateConfig({ cast: { enabled: false } });
    return { ok: true };
  },
  'POST /api/cast/pairing/refresh': async () => {
    cast.refreshPairing();
    return { ok: true };
  },
  'POST /api/cast/control': async (b) => ({ ok: await cast.control(b.action, b.value) }),
  'POST /api/cast/ytdlp/update': async () => {
    await cast.updateYtdlp();
    return { ok: !cast.state.ytdlp.error, error: cast.state.ytdlp.error };
  },
  'POST /api/mirror/start': async (b) => {
    await mirror.start(b.serial);
    return { ok: true };
  },
  'POST /api/mirror/stop': async () => {
    mirror.stop();
    return { ok: true };
  },
  'POST /api/mirror/fullscreen': async () => ({ ok: await mirror.toggleFullscreen() }),
  'POST /api/mirror/connect': async (b) => ({ ok: true, message: await mirror.connect(b.host, b.port) }),
  'POST /api/mirror/disconnect': async (b) => ({ ok: true, message: await mirror.disconnect(b.target) }),
  'POST /api/mirror/tcpip': async (b) => ({ ok: true, message: await mirror.enableTcpip(b.serial, b.host) }),
  'POST /api/mirror/pair': async (b) => ({ ok: true, message: await mirror.pair(b.hostPort, b.code) }),
  'POST /api/mirror/refresh': async () => {
    await mirror.refresh();
    return { ok: true };
  },
  'POST /api/quit': async () => {
    setTimeout(() => shutdown(0), 100);
    return { ok: true };
  }
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // DNS リバインディング対策：Host はループバックのみ許可
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
    res.writeHead(403);
    return res.end();
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    for (const line of appLog.lines.slice(-150)) res.write(`event: log\ndata: ${JSON.stringify(line)}\n\n`);
    clients.add(res);
    const ka = setInterval(() => res.write(': ka\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ka);
      clients.delete(res);
    });
    return;
  }

  const key = `${req.method} ${url.pathname}`;
  if (routes[key]) {
    // CSRF 対策：独自ヘッダー必須（他オリジンからはプリフライトで弾かれる）
    if (req.method === 'POST' && req.headers['x-motivnavi-cast'] !== '1') return sendJson(res, 403, { ok: false, error: 'forbidden' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      sendJson(res, 200, await routes[key](body));
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'GET') {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
    return;
  }
  res.writeHead(405);
  res.end();
});

let shuttingDown = false;
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('終了します');
  mirror.shutdown();
  await Promise.race([cast.shutdown(), new Promise((r) => setTimeout(r, 4000))]);
  for (const res of clients) res.end();
  server.close();
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('unhandledRejection', (err) => log.error(`unhandledRejection: ${err?.stack || err}`));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`ポート ${config.uiPort} は使用中です（すでに起動している可能性があります）`);
    process.exit(3);
  }
  throw err;
});

server.listen(config.uiPort, '127.0.0.1', async () => {
  log.info(`Motivnavi Cast ${VERSION} 起動: http://127.0.0.1:${config.uiPort}/`);
  deps.mpv = await which(config.mpvPath || 'mpv');
  deps.adb = await which(config.adbPath || 'adb');
  deps.scrcpy = await which(config.scrcpyPath || 'scrcpy');
  if (!deps.mpv) log.error('mpv が見つかりません（sudo apt install mpv）');
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) log.warn(`Node.js ${process.version}: yt-dlp の YouTube 対応には Node.js 22 以上を推奨します`);
  await mirror.init().catch((e) => log.warn(`ミラーリング初期化: ${e.message}`));
  if (config.cast.enabled) await cast.start();
  else await cast.refreshYtdlp();
  if (!cast.state.ytdlp.path) log.warn('yt-dlp が見つかりません。「yt-dlp を最新版に更新」を押してください');
  schedulePush();
});
