import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
export const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'motivnavi-cast');
export const DATA_DIR = path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'motivnavi-cast');
export const STATE_DIR = path.join(process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state'), 'motivnavi-cast');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

export const DEFAULTS = {
  configVersion: 2,        // 設定ファイルの形式（移行処理用）
  uiPort: 47811,
  welcomeSeen: false,      // ようこそ画面を一度閉じたら true
  cast: {
    enabled: true,
    deviceName: `Motivnavi Cast (${os.hostname()})`,
    dialPort: 8099,
    pairingCode: true,
    quality: 720,          // 360 / 480 / 720 / 1080 / 0 (=最高)
    fullscreen: false,     // false = ウィンドウを最大化して表示
    hwdec: true,
    volume: 100,
    ytdlpPath: ''          // 空なら自動検出
  },
  mirror: {
    mode: 'usb',           // 'usb' | 'wifi'
    wifiHost: '',          // 空ならデフォルトゲートウェイ（テザリング中のスマホ）
    wifiPort: 5555,
    maxSize: 1280,
    bitrate: 4,            // Mbps
    maxFps: 30,
    audio: true,
    turnScreenOff: false,
    stayAwake: true,
    fullscreen: false,     // false = ウィンドウを最大化して表示
    alwaysOnTop: false,
    extraArgs: ''
  },
  adbPath: 'adb',
  scrcpyPath: 'scrcpy',
  mpvPath: 'mpv'
};

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else if (base && k in base) {
      out[k] = v;
    }
  }
  return out;
}

export function ensureDirs() {
  for (const d of [CONFIG_DIR, DATA_DIR, STATE_DIR]) fs.mkdirSync(d, { recursive: true });
}

export function loadConfig() {
  ensureDirs();
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    // 初回起動 or 壊れている場合はデフォルト
  }
  const cfg = deepMerge(DEFAULTS, saved);
  if ((Number(saved.configVersion) || 1) < 2) {
    // v2: 既定の表示を「全画面」から「ウィンドウ（最大化）」に変更
    cfg.cast.fullscreen = false;
    cfg.mirror.fullscreen = false;
    cfg.configVersion = 2;
    if (Object.keys(saved).length) {
      try {
        saveConfig(cfg);
      } catch {
        // 保存できなくても動作には影響しない
      }
    }
  }
  return cfg;
}

export function saveConfig(cfg) {
  ensureDirs();
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

export function mergeConfig(cfg, patch) {
  return deepMerge(cfg, patch);
}
