import { Player, PLAYER_STATUSES } from 'yt-cast-receiver';
import { MpvProcess } from './mpv.js';

const LOAD_TIMEOUT_MS = 90_000;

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
 * yt-cast-receiver の Player 実装。再生は mpv（＋ytdl_hook 経由の yt-dlp）に委譲する。
 * events: 'info' ({ videoId, title, paused }) — UI 表示用
 */
export class MpvPlayer extends Player {
  #mpv;
  #log;
  #loadToken = 0;
  #volume = { level: 100, muted: false };
  #title = '';
  #videoId = '';
  #lastSelfPauseAt = 0;
  #lastSelfSeekAt = 0;
  #waiters = new Set();

  constructor({ mpvPath, log, volume = 100 }) {
    super();
    this.#log = log;
    this.#volume.level = volume;
    this.#mpv = new MpvProcess({ mpvPath, log });
    this.#mpv.on('event', (ev) => this.#onMpvEvent(ev));
    this.#mpv.on('property', (name, value) => this.#onProperty(name, value));
    this.#mpv.on('exit', () => this.#onMpvExit());
  }

  /** 設定変更時に呼ぶ。次回 mpv 起動時から反映（再生中なら次の動画から）。 */
  configure({ ytdlpPath, ytdlRawOptions, quality, fullscreen, hwdec }) {
    const args = [
      '--force-window=no',
      '--keep-open=no',
      '--osc=yes',
      '--title=${media-title} - Motivnavi Cast',
      `--ytdl-format=${formatForQuality(quality)}`,
      '--cache=yes',
      '--demuxer-max-bytes=64MiB',
      '--demuxer-readahead-secs=20',
      `--volume=${this.#volume.level}`
    ];
    if (ytdlpPath) args.push(`--script-opts=ytdl_hook-ytdl_path=${ytdlpPath}`);
    if (ytdlRawOptions) args.push(`--ytdl-raw-options=${ytdlRawOptions}`);
    if (fullscreen) args.push('--fs');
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

  get nowPlaying() {
    return { videoId: this.#videoId, title: this.#title };
  }

  async #ensureMpv() {
    const wasRunning = this.#mpv.running;
    await this.#mpv.ensure();
    if (!wasRunning) {
      await Promise.all(['pause', 'media-title'].map((p) => this.#mpv.observe(p).catch(() => {})));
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
    try {
      await this.#ensureMpv();
      // loadfile の引数形式は mpv のバージョンで異なるため、start プロパティで開始位置を渡す
      await this.#mpv.set('start', position > 0 ? String(Math.floor(position)) : 'none');
      await this.#mpv.set('pause', false);
      const loaded = this.#waitForLoad(token);
      await this.#mpv.command('loadfile', url, 'replace');
      const ok = await loaded;
      if (token !== this.#loadToken) return false;
      await this.#mpv.set('start', 'none').catch(() => {});
      if (!ok) this.#log.warn(`再生できませんでした: ${video.id}（yt-dlp の更新で直ることがあります）`);
      return ok;
    } catch (err) {
      this.#log.error(`再生エラー: ${err.message}`);
      return false;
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
    this.#cancelWaiters();
    await this.#mpv.quit();
  }

  #onMpvEvent(ev) {
    switch (ev.event) {
      case 'file-loaded':
        for (const w of [...this.#waiters]) if (w.token === this.#loadToken) w.done(true);
        break;
      case 'end-file':
        if (ev.reason === 'error') {
          this.#log.warn(`mpv: 読み込み失敗 (${ev.file_error || 'unknown'})`);
          for (const w of [...this.#waiters]) if (w.token === this.#loadToken) w.done(false);
        } else if (ev.reason === 'eof' && this.#waiters.size === 0) {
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
      // ytdl_hook 解決前は URL がタイトルになるので無視
      if (!/^https?:\/\//.test(value) && !/^watch\?v=/.test(value)) {
        this.#title = value;
        this.emit('info', this.nowPlaying);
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
    // ユーザーが mpv ウィンドウを閉じた（q キー等）場合
    if (this.status === PLAYER_STATUSES.PLAYING || this.status === PLAYER_STATUSES.PAUSED || this.status === PLAYER_STATUSES.LOADING) {
      this.#videoId = '';
      this.#title = '';
      this.emit('info', this.nowPlaying);
      this.notifyExternalStateChange(PLAYER_STATUSES.STOPPED).catch(() => {});
    }
  }
}
