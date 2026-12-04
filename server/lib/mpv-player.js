import { Player, PLAYER_STATUSES } from 'yt-cast-receiver';
import { MpvProcess, sleep } from './mpv.js';
import { YtdlpResolver } from './resolver.js';
import { activateWindow } from './window.js';

const LOAD_TIMEOUT_MS = 90_000;
/** available_at までの待ちの上限（これ以上はおかしいので待たずに試す） */
const MAX_AVAILABLE_WAIT_MS = 30_000;
/** mpv へ渡すヘッダー（ytdl_hook と同じく、ストリーム取得に効くものだけ） */
const PASS_HEADERS = ['Referer', 'Origin', 'Cookie', 'X-Forwarded-For'];
/** YouTube の速度メニューと同じ範囲 */
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 2;

/** 画質設定 → yt-dlp のフォーマット指定（古いタブレットでもHWデコードしやすい H.264 を優先） */
export function formatForQuality(q) {
  const h = Number(q) || 0;
  if (!h) return 'bestvideo+bestaudio/best';
  return [
    `bestvideo[height<=?${h}][vcodec^=avc1]+bestaudio[acodec^=mp4a]`,
    `bestvideo[height<=?${h}]+bestaudio`,
    `best[height<=?${h}]`,
    'best'
  ].join('/');
}

/**
 * yt-cast-receiver の Player 実装。URL の解決は yt-dlp（resolver.js）、再生は mpv に任せる。
 * events: 'info' ({ videoId, title, paused }) — UI 表示用
 *         'speed' (speed: number) — 再生速度が変わった（スマホ・UI・mpv のキー操作のどれからでも）
 *         'fullscreen' (on: boolean) — 全画面表示が切り替わった（UI・mpv の F キーのどちらからでも）
 */
export class MpvPlayer extends Player {
  #mpv;
  #log;
  #loadToken = 0;
  #volume = { level: 100, muted: false };
  #speed = 1;
  #fullscreen = false;
  #title = '';
  #videoId = '';
  #lastSelfPauseAt = 0;
  #lastSelfSeekAt = 0;
  #waiters = new Set();
  #resolver;
  #resolveAbort = null;
  #lastMpvError = '';

  constructor({ mpvPath, log, volume = 100 }) {
    super();
    this.#log = log;
    this.#volume.level = volume;
    this.#resolver = new YtdlpResolver({ log });
    this.#mpv = new MpvProcess({ mpvPath, log });
    this.#mpv.on('event', (ev) => this.#onMpvEvent(ev));
    this.#mpv.on('property', (name, value) => this.#onProperty(name, value));
    this.#mpv.on('exit', () => this.#onMpvExit());
  }

  /** 設定変更時に呼ぶ。mpv の引数は次回 mpv 起動時から、yt-dlp の設定は次の動画から反映。 */
  configure({ ytdlpPath, ytdlArgs = [], quality, fullscreen, hwdec }) {
    this.#resolver.configure({ ytdlpPath, args: ytdlArgs, format: formatForQuality(quality) });
    const args = [
      '--force-window=no',
      '--keep-open=no',
      '--osc=yes',
      '--title=${media-title} - Motivnavi Cast',
      // URL は自前で解決して渡すので ytdl_hook は使わない
      '--ytdl=no',
      '--cache=yes',
      '--demuxer-max-bytes=64MiB',
      '--demuxer-readahead-secs=20',
      `--volume=${this.#volume.level}`
    ];
    // 全画面にしない場合はウィンドウを最大化して開く（UI の「全画面表示」や F キーで切替可）
    args.push(fullscreen ? '--fs' : '--window-maximized=yes');
    args.push(`--hwdec=${hwdec ? 'auto-safe' : 'no'}`);
    this.#mpv.setArgs(args);
  }
  urlFor(video) {
    return `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`;
  }

  /** テスト用：mpv に追加の引数を渡す */
  addArgs(extra) {
    this.#mpv.setArgs([...this.#mpv.args, ...extra]);
  }

  get speed() {
    return this.#speed;
  }

  /** 再生速度を変える（0.25〜2倍、0.05 刻みに丸める）。mpv の速度は次の動画にも引き継がれる。 */
  async setSpeed(value) {
    let v = Number(value);
    if (!Number.isFinite(v) || v <= 0) throw new Error(`invalid speed: ${value}`);
    v = Math.round(Math.min(MAX_SPEED, Math.max(MIN_SPEED, v)) * 20) / 20;
    if (this.#mpv.running) {
      // 変更は observe_property 経由で #onProperty に届き、そこで 'speed' を emit する
      await this.#mpv.set('speed', v);
      this.#mpv.command('show-text', `再生速度 ${v}x`, 1500).catch(() => {});
    } else if (v !== this.#speed) {
      this.#speed = v;
      this.emit('speed', v);
    }
    return true;
  }

  get fullscreen() {
    return this.#fullscreen;
  }

  /** 全画面表示を切り替える（mpv のウィンドウが開いているときだけ） */
  async toggleFullscreen() {
    if (!this.#mpv.running) throw new Error('動画を再生していません');
    await this.#mpv.command('cycle', 'fullscreen');
    // UI から押した場合、mpv のウィンドウが後ろに隠れていることがあるので前面に出す
    activateWindow({ pid: this.#mpv.pid }).catch(() => {});
    return true;
  }

  get nowPlaying() {
    return { videoId: this.#videoId, title: this.#title };
  }

  async #ensureMpv() {
    const wasRunning = this.#mpv.running;
    await this.#mpv.ensure();
    if (!wasRunning) {
      // 速度は observe より先に設定する（起動直後の 1.0 を通知しないため）
      await this.#mpv.set('speed', this.#speed).catch(() => {});
      await Promise.all(['pause', 'media-title', 'speed', 'fullscreen'].map((p) => this.#mpv.observe(p).catch(() => {})));
      // 再生失敗の理由（HTTP 403 など）をログに出すため、mpv のエラーメッセージを受け取る
      await this.#mpv.command('request_log_messages', 'warn').catch(() => {});
      await this.#mpv.set('mute', this.#volume.muted).catch(() => {});
    }
  }

  async doPlay(video, position) {
    const token = ++this.#loadToken;
    this.#cancelWaiters();
    this.#videoId = video.id;
    this.#title = '';
    this.emit('info', this.nowPlaying);
    const url = this.urlFor(video);
    this.#log.info(`再生要求: ${url} (開始位置 ${Math.round(position || 0)}秒)`);
    this.#abortResolve();
    const ac = new AbortController();
    this.#resolveAbort = ac;
    try {
      // 1. yt-dlp でストリーム URL を取得
      const info = await this.#resolver.resolve(url, ac.signal);
      if (token !== this.#loadToken) return false;
      this.#title = info.title;
      this.emit('info', this.nowPlaying);

      // 2. URL が有効になる時刻（available_at）まで待つ。待たずに開くと HTTP 403 になる
      const waitMs = info.availableAt ? info.availableAt * 1000 - Date.now() + 500 : 0;
      if (waitMs > 0) {
        this.#log.info(`ストリームが有効になるまで ${(waitMs / 1000).toFixed(1)}秒 待ちます`);
        await sleep(Math.min(waitMs, MAX_AVAILABLE_WAIT_MS));
        if (token !== this.#loadToken) return false;
      }

      // 3. mpv で再生
      await this.#ensureMpv();
      await this.#applyStreamOptions(info);
      // loadfile の引数形式は mpv のバージョンで異なるため、start プロパティで開始位置を渡す
      await this.#mpv.set('start', position > 0 ? String(Math.floor(position)) : 'none');
      await this.#mpv.set('pause', false);
      this.#lastMpvError = '';
      const loaded = this.#waitForLoad(token);
      await this.#mpv.command('loadfile', info.video, 'replace');
      const ok = await loaded;
      if (token !== this.#loadToken) return false;
      await this.#mpv.set('start', 'none').catch(() => {});
      if (!ok) {
        this.#log.warn(`再生できませんでした: ${video.id}${this.#lastMpvError ? `（${this.#lastMpvError}）` : ''}`);
      }
      return ok;
    } catch (err) {
      if (err?.name === 'AbortError' || token !== this.#loadToken) return false;
      this.#log.error(`再生エラー (${video.id}): ${err.message}`);
      return false;
    } finally {
      if (this.#resolveAbort === ac) this.#resolveAbort = null;
    }
  }

  /** タイトル・HTTP ヘッダー・音声トラック（映像と音声が別ストリームの場合）を mpv に設定 */
  async #applyStreamOptions(info) {
    const h = info.headers || {};
    const fields = PASS_HEADERS.filter((k) => h[k]).map((k) => `${k}: ${h[k]}`);
    await this.#mpv.set('force-media-title', info.title || '').catch(() => {});
    if (h['User-Agent']) await this.#mpv.set('user-agent', h['User-Agent']).catch(() => {});
    await this.#mpv.set('http-header-fields', fields).catch(() => this.#mpv.set('http-header-fields', fields.join(',')));
    await this.#mpv.set('audio-files', info.audio ? [info.audio] : []);
  }

  #abortResolve() {
    if (this.#resolveAbort) {
      this.#resolveAbort.abort();
      this.#resolveAbort = null;
    }
  }

  #waitForLoad(token) {
    return new Promise((resolve) => {
      const w = {
        token,
        done: (v) => {
          clearTimeout(timer);
          this.#waiters.delete(w);
          resolve(v);
        }
      };
      const timer = setTimeout(() => w.done(false), LOAD_TIMEOUT_MS);
      this.#waiters.add(w);
    });
  }

  #cancelWaiters() {
    for (const w of [...this.#waiters]) w.done(false);
  }

  async doPause() {
    if (!this.#mpv.running) return false;
    this.#lastSelfPauseAt = Date.now();
    await this.#mpv.set('pause', true);
    return true;
  }

  async doResume() {
    if (!this.#mpv.running) return false;
    this.#lastSelfPauseAt = Date.now();
    await this.#mpv.set('pause', false);
    return true;
  }

  async doStop() {
    this.#loadToken++;
    this.#abortResolve();
    this.#cancelWaiters();
    this.#videoId = '';
    this.#title = '';
    this.emit('info', this.nowPlaying);
    if (this.#mpv.running) await this.#mpv.command('stop').catch(() => {});
    return true;
  }

  async doSeek(position) {
    if (!this.#mpv.running) return false;
    this.#lastSelfSeekAt = Date.now();
    await this.#mpv.command('seek', position, 'absolute');
    return true;
  }

  async doSetVolume(volume) {
    this.#volume = { level: volume.level, muted: volume.muted };
    if (this.#mpv.running) {
      await this.#mpv.set('volume', volume.level).catch(() => {});
      await this.#mpv.set('mute', volume.muted).catch(() => {});
    }
    return true;
  }

  async doGetVolume() {
    return { ...this.#volume };
  }

  async doGetPosition() {
    if (!this.#mpv.running) return 0;
    return Number(await this.#mpv.get('time-pos', 0)) || 0;
  }

  async doGetDuration() {
    if (!this.#mpv.running) return 0;
    return Number(await this.#mpv.get('duration', 0)) || 0;
  }

  async shutdown() {
    this.#abortResolve();
    this.#cancelWaiters();
    await this.#mpv.quit();
  }

  #onMpvEvent(ev) {
    switch (ev.event) {
      case 'file-loaded':
        for (const w of [...this.#waiters]) if (w.token === this.#loadToken) w.done(true);
        break;
      case 'log-message':
        // request_log_messages で受け取る mpv 内部のメッセージ（HTTP 403 など）
        if (ev.level === 'error' || ev.level === 'fatal') {
          const text = `[${ev.prefix}] ${String(ev.text || '').trim()}`;
          this.#lastMpvError = text.slice(0, 200);
          this.#log.warn(`mpv: ${text}`);
        } else if (ev.level === 'warn') {
          this.#log.debug(`mpv: [${ev.prefix}] ${String(ev.text || '').trim()}`);
        }
        break;
      case 'end-file':
        if (ev.reason === 'error') {
          this.#log.warn(`mpv: 読み込み失敗 (${ev.file_error || 'unknown'})`);
          for (const w of [...this.#waiters]) if (w.token === this.#loadToken) w.done(false);
        } else if (ev.reason === 'eof' && this.#waiters.size === 0 && !this.#resolveAbort) {
          // 次の動画の URL 取得中（#resolveAbort あり）に前の動画が終わった場合は何もしない
          this.#onPlaybackFinished();
        }
        break;
      case 'playback-restart':
        // mpv ウィンドウ上でのシーク操作などを送信元（スマホ）へ反映
        if (Date.now() - this.#lastSelfSeekAt > 1500 && this.status === PLAYER_STATUSES.PLAYING) {
          this.notifyExternalStateChange().catch(() => {});
        }
        break;
      default:
        break;
    }
  }

  #onProperty(name, value) {
    if (name === 'media-title' && value) {
      // force-media-title 未設定時は URL がタイトルになるので無視
      if (!/^https?:\/\//.test(value) && !/^watch\?v=/.test(value)) {
        this.#title = value;
        this.emit('info', this.nowPlaying);
      }
    } else if (name === 'speed') {
      // mpv ウィンドウ上の [ ] キーで変えた場合もここに来る
      const v = Number(value);
      if (Number.isFinite(v) && v > 0 && v !== this.#speed) {
        this.#speed = Math.round(v * 100) / 100;
        this.emit('speed', this.#speed);
      }
    } else if (name === 'fullscreen') {
      const on = value === true;
      if (on !== this.#fullscreen) {
        this.#fullscreen = on;
        this.emit('fullscreen', on);
      }
    } else if (name === 'pause') {
      if (Date.now() - this.#lastSelfPauseAt < 1500) return;
      // mpv ウィンドウ上で一時停止/再開された（スペースキーやクリック）
      if (value === true && this.status === PLAYER_STATUSES.PLAYING) {
        this.notifyExternalStateChange(PLAYER_STATUSES.PAUSED).catch(() => {});
      } else if (value === false && this.status === PLAYER_STATUSES.PAUSED) {
        this.notifyExternalStateChange(PLAYER_STATUSES.PLAYING).catch(() => {});
      }
    }
  }

  async #onPlaybackFinished() {
    this.#log.info('再生終了 → 次の動画へ');
    try {
      await this.pause();
      const moved = await this.next();
      if (!moved) await this.stop();
    } catch (err) {
      this.#log.warn(`次の動画へ進めませんでした: ${err.message}`);
    }
  }

  #onMpvExit() {
    this.#cancelWaiters();
    if (this.#fullscreen) {
      this.#fullscreen = false;
      this.emit('fullscreen', false);
    }
    // ユーザーが mpv ウィンドウを閉じた（q キー等）場合
    if (this.status === PLAYER_STATUSES.PLAYING || this.status === PLAYER_STATUSES.PAUSED || this.status === PLAYER_STATUSES.LOADING) {
      this.#videoId = '';
      this.#title = '';
      this.emit('info', this.nowPlaying);
      this.notifyExternalStateChange(PLAYER_STATUSES.STOPPED).catch(() => {});
    }
  }
}
