import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { run, which } from './proc.js';
import { getNetworkInfo } from './net.js';
import { maximizeWindow, toggleFullscreenWindow } from './window.js';

export const MIRROR_TITLE = 'Motivnavi Cast ミラーリング';

/** `adb devices -l` の出力を解析 */
export function parseAdbDevices(text) {
  const devices = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const [serial, state] = parts;
    if (!serial || !state) continue;
    const props = {};
    for (const p of parts.slice(2)) {
      const i = p.indexOf(':');
      if (i > 0) props[p.slice(0, i)] = p.slice(i + 1);
    }
    const isTcp = /^[\d.]+:\d+$/.test(serial) || /^\[.*\]:\d+$/.test(serial) || serial.includes('._adb-tls-connect._tcp');
    devices.push({
      serial,
      state, // device | unauthorized | offline | ...
      transport: isTcp ? 'wifi' : 'usb',
      model: (props.model || props.device || '').replace(/_/g, ' ')
    });
  }
  return devices;
}

/** scrcpy のバージョン文字列 → メジャー番号 */
export function parseScrcpyMajor(text) {
  const m = /scrcpy\s+v?(\d+)\.(\d+)/i.exec(text || '');
  return m ? Number(m[1]) : 0;
}

/** 設定から scrcpy の引数を組み立てる（バージョン差を吸収） */
export function buildScrcpyArgs(serial, opt, major) {
  const args = ['-s', serial, '--window-title', MIRROR_TITLE];
  if (opt.maxSize) args.push(`--max-size=${opt.maxSize}`);
  if (opt.bitrate) args.push(major >= 2 ? `--video-bit-rate=${opt.bitrate}M` : `--bit-rate=${opt.bitrate}M`);
  if (opt.maxFps) args.push(`--max-fps=${opt.maxFps}`);
  if (major >= 2 && !opt.audio) args.push('--no-audio');
  if (opt.turnScreenOff) args.push('--turn-screen-off');
  if (opt.stayAwake) args.push('--stay-awake');
  if (opt.fullscreen) args.push('--fullscreen');
  if (opt.alwaysOnTop) args.push('--always-on-top');
  if (opt.extraArgs) args.push(...splitArgs(opt.extraArgs));
  return args;
}

/** 空白区切り（"..." / '...' のクォート対応） */
export function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * scrcpy によるミラーリング（タッチ操作可）。
 * USB 接続 と Wi-Fi（ADB over TCP/IP）接続を切り替えて使う。
 * events: 'change'
 */
export class MirrorService extends EventEmitter {
  #cfg;
  #log;
  #proc = null;
  #pollTimer = null;
  #busy = false;
  state = {
    adb: '',
    scrcpy: '',
    scrcpyVersion: '',
    devices: [],
    running: false,
    runningSerial: '',
    busy: '',
    lastError: '',
    lastMessage: ''
  };

  constructor(cfg, log) {
    super();
    this.#cfg = cfg;
    this.#log = log;
  }

  #changed() {
    this.emit('change');
  }

  get #adb() {
    return this.#cfg.adbPath || 'adb';
  }

  async init() {
    this.state.adb = await which(this.#adb);
    this.state.scrcpy = await which(this.#cfg.scrcpyPath || 'scrcpy');
    if (this.state.scrcpy) {
      const r = await run(this.state.scrcpy, ['--version'], { timeout: 10000 });
      this.state.scrcpyVersion = (r.stdout || r.stderr).split('\n')[0].replace(/<[^>]*>/g, '').trim();
    }
    if (this.state.adb) await run(this.#adb, ['start-server'], { timeout: 15000 });
    await this.refresh();
    this.#pollTimer = setInterval(() => this.refresh().catch(() => {}), 3000);
  }

  applyConfig(cfg) {
    this.#cfg = cfg;
  }

  async refresh() {
    if (!this.state.adb) return;
    const r = await run(this.#adb, ['devices', '-l'], { timeout: 8000 });
    const devices = parseAdbDevices(r.stdout);
    if (JSON.stringify(devices) !== JSON.stringify(this.state.devices)) {
      this.state.devices = devices;
      this.#changed();
    }
  }

  async #task(label, fn) {
    if (this.#busy) throw new Error('別の処理を実行中です');
    this.#busy = true;
    this.state.busy = label;
    this.state.lastError = '';
    this.state.lastMessage = '';
    this.#changed();
    try {
      const msg = await fn();
      this.state.lastMessage = msg || '';
      return msg;
    } catch (err) {
      this.state.lastError = err.message;
      this.#log.warn(`${label}: ${err.message}`);
      throw err;
    } finally {
      this.#busy = false;
      this.state.busy = '';
      await this.refresh().catch(() => {});
      this.#changed();
    }
  }

  /** Wi-Fi 接続先の既定値：設定値、なければデフォルトゲートウェイ（テザリング中のスマホ） */
  defaultWifiHost() {
    return this.#cfg.mirror.wifiHost || getNetworkInfo().gateway || '';
  }

  /** adb connect host:port */
  connect(host, port) {
    host = (host || this.defaultWifiHost()).trim();
    port = Number(port || this.#cfg.mirror.wifiPort || 5555);
    return this.#task('Wi-Fi 接続', async () => {
      if (!host) throw new Error('スマホのIPアドレスがわかりません（テザリングに接続しているか確認してください）');
      const r = await run(this.#adb, ['connect', `${host}:${port}`], { timeout: 15000 });
      const out = (r.stdout + r.stderr).trim();
      if (/connected to|already connected/i.test(out)) {
        this.#log.info(`adb: ${out}`);
        return `${host}:${port} に接続しました`;
      }
      if (/refused/i.test(out)) {
        throw new Error(`${host}:${port} に接続できません。スマホ側が Wi-Fi 接続待ちになっていません（方法1 または 方法2 を先に行ってください）`);
      }
      if (/timed out|no route|unreachable/i.test(out)) {
        throw new Error(`${host}:${port} に届きません。テザリングに接続しているか、IP アドレスが正しいか確認してください`);
      }
      throw new Error(out || '接続できませんでした');
    });
  }

  disconnect(target) {
    return this.#task('切断', async () => {
      const r = await run(this.#adb, target ? ['disconnect', target] : ['disconnect'], { timeout: 10000 });
      return (r.stdout + r.stderr).trim();
    });
  }

  /**
   * USB で接続中の端末を TCP/IP モード（ポート5555）に切り替え、Wi-Fi で接続し直す。
   * テザリング中でも使える方式（Android のワイヤレスデバッグはホットスポット中だと使えない機種が多い）。
   * 端末を再起動するまで有効。
   */
  enableTcpip(serial, host) {
    return this.#task('Wi-Fi モードへ切替', async () => {
      const usb = this.state.devices.filter((d) => d.transport === 'usb' && d.state === 'device');
      const dev = serial ? usb.find((d) => d.serial === serial) : usb[0];
      if (!dev) throw new Error('USB で接続された（許可済みの）端末が見つかりません');
      const port = Number(this.#cfg.mirror.wifiPort || 5555);
      let ip = (host || this.defaultWifiHost()).trim();
      if (!ip) ip = await this.#guessPhoneIp(dev.serial);
      const r = await run(this.#adb, ['-s', dev.serial, 'tcpip', String(port)], { timeout: 15000 });
      if (r.code !== 0) throw new Error((r.stdout + r.stderr).trim() || 'adb tcpip に失敗しました');
      if (!ip) throw new Error('TCP/IP モードにしましたが、スマホのIPアドレスがわかりません。IPを入力して「接続」を押してください');
      // adbd の再起動待ち
      for (let i = 0; i < 8; i++) {
        await new Promise((res) => setTimeout(res, 1000));
        const c = await run(this.#adb, ['connect', `${ip}:${port}`], { timeout: 10000 });
        if (/connected to|already connected/i.test(c.stdout + c.stderr)) {
          this.#log.info(`adb: ${ip}:${port} に接続（USB ケーブルを抜いても使えます）`);
          return `${ip}:${port} に接続しました。USB ケーブルを抜いても使えます`;
        }
      }
      throw new Error(`${ip}:${port} に接続できませんでした`);
    });
  }

  /** スマホ側のIPを adb shell から推測（ゲートウェイが取れない場合の保険） */
  async #guessPhoneIp(serial) {
    const r = await run(this.#adb, ['-s', serial, 'shell', 'ip', '-4', '-o', 'addr', 'show'], { timeout: 8000 });
    const ips = [...r.stdout.matchAll(/inet (\d+\.\d+\.\d+\.\d+)\//g)].map((m) => m[1]).filter((ip) => !ip.startsWith('127.'));
    const mine = getNetworkInfo().addresses.map((a) => a.address);
    // 同じ /24 にあるアドレスを優先
    const same = ips.find((ip) => mine.some((m) => m.split('.').slice(0, 3).join('.') === ip.split('.').slice(0, 3).join('.')));
    return same || '';
  }

  /** Android 11+ のワイヤレスデバッグのペアリング */
  pair(hostPort, code) {
    return this.#task('ペアリング', async () => {
      if (!/^[\w.\-[\]:]+:\d+$/.test(hostPort || '')) throw new Error('「IPアドレス:ポート」の形式で入力してください');
      if (!/^\d{6}$/.test(code || '')) throw new Error('ペアリングコードは6桁の数字です');
      const r = await run(this.#adb, ['pair', hostPort, code], { timeout: 20000 });
      const out = (r.stdout + r.stderr).trim();
      if (/successfully paired/i.test(out)) {
        this.#log.info(`adb: ${out}`);
        return 'ペアリングしました。次に「ワイヤレスデバッグ」画面の IP アドレスとポートで接続してください';
      }
      throw new Error(out || 'ペアリングに失敗しました');
    });
  }

  /** ミラーリング開始。serial 未指定なら選択中モードの最初の端末 */
  async start(serial) {
    if (this.#proc) throw new Error('すでにミラーリング中です');
    if (!this.state.scrcpy) throw new Error('scrcpy がインストールされていません');
    await this.refresh();
    const mode = this.#cfg.mirror.mode;
    const ready = this.state.devices.filter((d) => d.state === 'device');
    const dev = serial ? ready.find((d) => d.serial === serial) : ready.find((d) => d.transport === mode);
    if (!dev) {
      const unauth = this.state.devices.find((d) => d.state === 'unauthorized');
      throw new Error(
        unauth
          ? 'スマホ側で「USB デバッグを許可しますか？」を許可してください'
          : mode === 'usb'
            ? 'USB で接続された端末がありません'
            : 'Wi-Fi で接続された端末がありません（先に「接続」してください）'
      );
    }
    const major = parseScrcpyMajor(this.state.scrcpyVersion);
    const args = buildScrcpyArgs(dev.serial, this.#cfg.mirror, major);
    this.#log.info(`scrcpy 起動: ${args.join(' ')}`);
    const env = { ...process.env, ADB: this.state.adb };
    const proc = spawn(this.state.scrcpy, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.#proc = proc;
    this.state.running = true;
    this.state.runningSerial = dev.serial;
    this.state.lastError = '';
    let tail = '';
    // 全画面にしない場合は、ウィンドウが開いたら最大化する（scrcpy に最大化オプションがないため）
    let maxTimer = null;
    const scheduleMaximize = () => {
      if (maxTimer === false) return;
      clearTimeout(maxTimer);
      maxTimer = false;
      const match = { pid: proc.pid, title: MIRROR_TITLE };
      // ウィンドウの表示とタイミングが重なることがあるので 2 回試す
      for (const ms of [300, 1500]) {
        setTimeout(() => {
          if (this.#proc === proc) maximizeWindow(match).catch(() => {});
        }, ms);
      }
    };
    if (!this.#cfg.mirror.fullscreen) maxTimer = setTimeout(scheduleMaximize, 2500);
    else maxTimer = false;
    const onOut = (d) => {
      const s = String(d);
      tail = (tail + s).slice(-1500);
      // 最初の映像フレームでウィンドウが作られる（「Texture: 1080x2400」などのログ）
      if (maxTimer !== false && /Texture:|Renderer:/i.test(s)) scheduleMaximize();
      for (const line of s.split('\n')) if (line.trim()) this.#log.debug(`scrcpy: ${line.trim()}`);
    };
    proc.stdout.on('data', onOut);
    proc.stderr.on('data', onOut);
    proc.on('error', (err) => {
      this.state.lastError = err.message;
    });
    proc.on('exit', (code, signal) => {
      clearTimeout(maxTimer);
      this.#proc = null;
      this.state.running = false;
      this.state.runningSerial = '';
      if (code && code !== 0 && signal !== 'SIGTERM') {
        const errLine = tail.split('\n').filter((l) => /ERROR|error/.test(l)).pop() || tail.trim().split('\n').pop() || '';
        this.state.lastError = `scrcpy が終了しました (code ${code}) ${errLine}`.trim();
        this.#log.warn(this.state.lastError);
      } else {
        this.#log.info('ミラーリングを終了しました');
      }
      this.#changed();
    });
    this.#changed();
  }

  stop() {
    if (this.#proc) this.#proc.kill('SIGTERM');
  }

  /** ミラーリング画面の全画面表示を切り替える */
  async toggleFullscreen() {
    if (!this.#proc) throw new Error('ミラーリングしていません');
    const ok = await toggleFullscreenWindow({ pid: this.#proc.pid, title: MIRROR_TITLE });
    if (!ok) throw new Error('この環境では切り替えられません。ミラーリング画面で Alt+F を押してください');
    return true;
  }

  shutdown() {
    clearInterval(this.#pollTimer);
    this.stop();
  }
}
