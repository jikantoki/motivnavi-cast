import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import YouTubeCastReceiver, { DataStore, PLAYER_STATUSES } from 'yt-cast-receiver';
import { DATA_DIR } from './config.js';
import { MpvPlayer } from './mpv-player.js';
import { installSpeedBridge } from './speed-bridge.js';
import { resolveYtdlp, getYtdlpVersion, ytdlArgs, updateYtdlp } from './ytdlp.js';

/** 受信機のセッション情報（スクリーンIDなど）を JSON ファイルに保存する DataStore */
class JsonDataStore extends DataStore {
  #file;
  #data = {};
  constructor(file) {
    super();
    this.#file = file;
    try {
      this.#data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      this.#data = {};
    }
  }
  async set(key, value) {
    this.#data[key] = value;
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    fs.writeFileSync(this.#file, JSON.stringify(this.#data));
  }
  async get(key) {
    return this.#data[key] ?? null;
  }
}

const STATUS_LABEL = {
  [PLAYER_STATUSES.IDLE]: 'idle',
  [PLAYER_STATUSES.PLAYING]: 'playing',
  [PLAYER_STATUSES.PAUSED]: 'paused',
  [PLAYER_STATUSES.LOADING]: 'loading',
  [PLAYER_STATUSES.STOPPED]: 'stopped'
};

/**
 * YouTube キャスト受信サービス。
 *  - DIAL（同一ネットワークでの自動検出）
 *  - テレビコードでリンク（ネットワーク探索ができないテザリング環境向け）
 * events: 'change'
 */
export class CastService extends EventEmitter {
  #cfg;
  #log;
  #receiverLog;
  #player;
  #receiver = null;
  #speedBridge = null;
  #pairing = null;
  #pairingTimer = null;
  state = {
    status: 'stopped', // stopped | starting | running | error
    error: '',
    senders: [],
    pairingCode: '',
    pairingStatus: 'off', // off | requesting | ok | error
    pairingError: '',
    player: { status: 'idle', videoId: '', title: '', position: 0, duration: 0, volume: 100, muted: false, speed: 1, fullscreen: false },
    ytdlp: { path: '', version: '', updating: false, error: '' }
  };

  constructor(cfg, log, receiverLog) {
    super();
    this.#cfg = cfg;
    this.#log = log;
    this.#receiverLog = receiverLog;
    this.#player = new MpvPlayer({ mpvPath: cfg.mpvPath, log, volume: cfg.cast.volume });
    this.#player.on('info', (info) => {
      Object.assign(this.state.player, info);
      this.#changed();
    });
    this.#player.on('state', ({ current }) => {
      this.state.player.status = STATUS_LABEL[current.status] || 'idle';
      this.state.player.position = current.position || 0;
      this.state.player.duration = current.duration || 0;
      this.state.player.volume = current.volume?.level ?? this.state.player.volume;
      this.state.player.muted = !!current.volume?.muted;
      this.#changed();
    });
    this.#player.on('speed', (speed) => this.#onSpeedChanged(speed));
    this.#player.on('fullscreen', (on) => {
      this.state.player.fullscreen = on;
      this.#changed();
    });
  }

  #onSpeedChanged(speed) {
    this.state.player.speed = speed;
    this.#log.info(`再生速度: ${speed}x`);
    this.#changed();
    this.#speedBridge?.notify(speed);
    // スマホ側のシークバーを今の位置に合わせ直す
    if (this.#player.status === PLAYER_STATUSES.PLAYING || this.#player.status === PLAYER_STATUSES.PAUSED) {
      this.#player.notifyExternalStateChange().catch(() => {});
    }
  }

  async #setupSpeedBridge() {
    if (this.#speedBridge) return;
    const bridge = await installSpeedBridge(this.#log);
    if (!bridge) return;
    this.#speedBridge = bridge;
    bridge.on('setSpeed', (v) => {
      this.#log.info(`スマホから再生速度の変更: ${v}x`);
      this.#player.setSpeed(v).catch((err) => this.#log.warn(`再生速度を変更できません: ${err.message}`));
    });
    bridge.on('senderReady', () => {
      const v = this.#player.speed;
      // ライブラリの nowPlaying 応答の後に届くよう少し待つ
      if (v !== 1) setTimeout(() => bridge.notify(v), 500);
    });
  }

  #changed() {
    this.emit('change');
  }

  async refreshYtdlp() {
    const p = await resolveYtdlp(this.#cfg.cast.ytdlpPath);
    const version = await getYtdlpVersion(p);
    Object.assign(this.state.ytdlp, { path: p, version });
    this.#player.configure({
      ytdlpPath: p,
      ytdlArgs: ytdlArgs(version),
      quality: this.#cfg.cast.quality,
      fullscreen: this.#cfg.cast.fullscreen,
      hwdec: this.#cfg.cast.hwdec
    });
    this.#changed();
  }

  async updateYtdlp() {
    if (this.state.ytdlp.updating) return;
    this.state.ytdlp.updating = true;
    this.state.ytdlp.error = '';
    this.#changed();
    try {
      await updateYtdlp(this.#log);
    } catch (err) {
      this.state.ytdlp.error = err.message;
      this.#log.error(`yt-dlp の更新に失敗: ${err.message}`);
    } finally {
      this.state.ytdlp.updating = false;
      await this.refreshYtdlp();
      await this.#restartPlayerIfIdle();
    }
  }

  /** 設定変更を反映（受信機の再起動が必要な項目なら再起動） */
  async applyConfig(cfg, prev) {
    this.#cfg = cfg;
    await this.refreshYtdlp();
    await this.#restartPlayerIfIdle();
    const needsRestart =
      cfg.cast.deviceName !== prev.cast.deviceName || cfg.cast.dialPort !== prev.cast.dialPort;
    if (!cfg.cast.enabled) {
      await this.stop();
    } else if (this.state.status !== 'running' && this.state.status !== 'starting') {
      await this.start();
    } else if (needsRestart) {
      await this.stop();
      await this.start();
    } else if (cfg.cast.pairingCode !== prev.cast.pairingCode) {
      cfg.cast.pairingCode ? this.startPairing() : this.stopPairing();
    }
  }

  async #restartPlayerIfIdle() {
    const s = this.#player.status;
    if (s === PLAYER_STATUSES.IDLE || s === PLAYER_STATUSES.STOPPED) await this.#player.shutdown();
  }

  async start() {
    if (this.#receiver) return;
    this.state.status = 'starting';
    this.state.error = '';
    this.#changed();
    await this.refreshYtdlp();
    await this.#setupSpeedBridge();
    const name = this.#cfg.cast.deviceName || 'Motivnavi Cast';
    const receiver = new YouTubeCastReceiver(this.#player, {
      device: { name, screenName: name, brand: 'Motivnavi Cast', model: 'Linux' },
      dial: { port: this.#cfg.cast.dialPort, prefix: '/ytcr' },
      dataStore: new JsonDataStore(path.join(DATA_DIR, 'receiver-store.json')),
      logger: this.#receiverLog,
      logLevel: 'info'
    });
    receiver.on('senderConnect', (sender) => {
      this.#log.info(`接続: ${sender.name}${sender.user?.name ? ` (${sender.user.name})` : ''}`);
      this.#updateSenders();
    });
    receiver.on('senderDisconnect', (sender) => {
      this.#log.info(`切断: ${sender.name}`);
      this.#updateSenders();
    });
    receiver.on('error', (err) => this.#log.error(`受信機エラー: ${err.message}`));
    receiver.on('terminate', (err) => {
      this.#log.error(`受信機が停止しました: ${err.message}`);
      this.#receiver = null;
      this.stopPairing();
      this.state.status = 'error';
      this.state.error = err.message;
      this.state.senders = [];
      this.#changed();
    });
    this.#receiver = receiver;
    try {
      await receiver.start();
      this.state.status = 'running';
      this.#log.info(`キャスト受信を開始しました（名前: ${name} / DIAL ポート ${this.#cfg.cast.dialPort}）`);
      if (this.#cfg.cast.pairingCode) this.startPairing();
    } catch (err) {
      this.#receiver = null;
      this.state.status = 'error';
      this.state.error = err.message;
      this.#log.error(`キャスト受信を開始できません: ${err.message}`);
    }
    this.#changed();
  }

  async stop() {
    this.stopPairing();
    const r = this.#receiver;
    this.#receiver = null;
    this.#speedBridge?.reset();
    if (r) {
      try {
        await r.stop();
      } catch (err) {
        this.#log.warn(`停止時エラー: ${err.message}`);
      }
    }
    await this.#player.stop().catch(() => {});
    await this.#player.shutdown().catch(() => {});
    this.state.status = 'stopped';
    this.state.senders = [];
    this.#changed();
  }

  startPairing() {
    if (!this.#receiver || this.#pairing) return;
    const svc = this.#receiver.getPairingCodeRequestService();
    this.#pairing = svc;
    svc.on('request', () => {
      this.state.pairingStatus = 'requesting';
      this.#changed();
    });
    svc.on('response', (code) => {
      this.state.pairingCode = code;
      this.state.pairingStatus = 'ok';
      this.state.pairingError = '';
      this.#changed();
    });
    svc.on('error', (err) => {
      // エラー時サービスは停止する → 30秒後に自動再試行（テザリングが切れていた場合など）
      this.state.pairingStatus = 'error';
      this.state.pairingError = err.message;
      this.state.pairingCode = '';
      this.#pairing = null;
      this.#changed();
      clearTimeout(this.#pairingTimer);
      this.#pairingTimer = setTimeout(() => this.startPairing(), 30_000);
    });
    svc.start();
  }

  stopPairing() {
    clearTimeout(this.#pairingTimer);
    if (this.#pairing) {
      try {
        this.#pairing.stop();
      } catch {
        // なし
      }
    }
    this.#pairing = null;
    this.state.pairingCode = '';
    this.state.pairingStatus = 'off';
    this.#changed();
  }

  refreshPairing() {
    this.stopPairing();
    this.startPairing();
  }

  #updateSenders() {
    const list = this.#receiver ? this.#receiver.getConnectedSenders() : [];
    this.state.senders = list.map((s) => ({ name: s.name, user: s.user?.name || '' }));
    this.#changed();
  }

  /** UI からの再生操作。Player のメソッド経由で呼ぶとスマホ側にも状態が通知される。 */
  async control(action, value) {
    const p = this.#player;
    switch (action) {
      case 'speed':
        return p.setSpeed(value);
      case 'pause':
        return p.pause();
      case 'resume':
        return p.resume();
      case 'stop':
        return p.stop();
      case 'next':
        return p.next();
      case 'previous':
        return p.previous();
      case 'fullscreen':
        return p.toggleFullscreen();
      default:
        throw new Error(`unknown action: ${action}`);
    }
  }

  async pollPosition() {
    if (this.state.player.status !== 'playing' && this.state.player.status !== 'paused') return;
    this.state.player.position = await this.#player.getPosition();
    this.state.player.duration = await this.#player.getDuration();
    this.#changed();
  }

  async shutdown() {
    await this.stop();
  }
}
