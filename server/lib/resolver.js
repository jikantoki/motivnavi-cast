import { spawn } from 'node:child_process';

const RESOLVE_TIMEOUT_MS = 60_000;

/**
 * yt-dlp で再生用のストリーム URL を取り出す。
 *
 * 以前は mpv の ytdl_hook に任せていたが、yt-dlp 2026.11 以降は TV クライアントの URL に
 * 「この時刻までは使えない（available_at）」という待ち時間が付くようになり、
 * 取得直後に開く ytdl_hook では 403 で再生に失敗することがあった。
 * ここで available_at を受け取り、呼び出し側で待ってから mpv に渡す。
 */
export class YtdlpResolver {
  #log;
  #path = '';
  #args = [];
  #format = 'best';

  constructor({ log }) {
    this.#log = log;
  }

  configure({ ytdlpPath, args = [], format }) {
    this.#path = ytdlpPath || '';
    this.#args = args;
    if (format) this.#format = format;
  }

  /**
   * @returns {Promise<{ title: string, isLive: boolean, video: string, audio: string,
   *   headers: Record<string,string>, availableAt: number }>} availableAt は UNIX 秒（0 なら待ち不要）
   */
  async resolve(url, signal) {
    if (!this.#path) throw new Error('yt-dlp が見つかりません（「最新版に更新」を押してください）');
    const args = ['-J', '--no-playlist', '-f', this.#format, ...this.#args, '--', url];
    const started = Date.now();
    const { stdout, stderr } = await this.#run(args, signal);
    const sec = ((Date.now() - started) / 1000).toFixed(1);
    this.#logWarnings(stderr);

    let d;
    try {
      d = JSON.parse(stdout);
    } catch {
      throw new Error(`yt-dlp の出力を読めません${firstError(stderr) ? `: ${firstError(stderr)}` : ''}`);
    }
    const formats = Array.isArray(d.requested_formats) && d.requested_formats.length ? d.requested_formats : [d];
    const hasVideo = (f) => f.vcodec && f.vcodec !== 'none';
    const hasAudio = (f) => f.acodec && f.acodec !== 'none';
    const videoFmt = formats.find(hasVideo) || formats[0];
    const audioFmt = formats.length > 1 ? formats.find((f) => f !== videoFmt && hasAudio(f)) : null;
    if (!videoFmt?.url) throw new Error('再生できる形式が見つかりません');

    const availableAt = Math.max(0, ...formats.map((f) => Number(f.available_at) || 0));
    this.#log.info(
      `yt-dlp: ${d.title || d.id} / 形式 ${d.format_id || videoFmt.format_id}` +
        `${d.is_live ? '（ライブ）' : ''} / 取得 ${sec}秒`
    );
    return {
      title: d.title || '',
      isLive: !!d.is_live,
      video: videoFmt.url,
      audio: audioFmt?.url || '',
      headers: videoFmt.http_headers || d.http_headers || {},
      availableAt
    };
  }

  #run(args, signal) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.#path, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
      } catch (err) {
        reject(err);
        return;
      }
      const out = [];
      let err = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`yt-dlp がタイムアウトしました（${RESOLVE_TIMEOUT_MS / 1000}秒）`));
      }, RESOLVE_TIMEOUT_MS);
      child.stdout.on('data', (c) => out.push(c));
      child.stderr.on('data', (c) => {
        if (err.length < 256 * 1024) err += c.toString('utf8');
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e.name === 'AbortError' ? e : new Error(`yt-dlp を起動できません: ${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (signal?.aborted) return; // 'error'（AbortError）側で処理済み
        if (code !== 0) {
          reject(new Error(firstError(err) || `yt-dlp が異常終了しました (code=${code})`));
          return;
        }
        resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: err });
      });
    });
  }

  /** 原因調査に役立つ警告だけをログに出す（長い行は切る） */
  #logWarnings(stderr) {
    const lines = stderr
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('WARNING:'));
    for (const l of lines.slice(0, 3)) this.#log.warn(`yt-dlp: ${l.slice(0, 300)}`);
    if (lines.length > 3) this.#log.warn(`yt-dlp: ほか警告 ${lines.length - 3} 件`);
  }
}

function firstError(stderr) {
  const line = String(stderr || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('ERROR:'));
  return line ? line.replace(/^ERROR:\s*/, '').slice(0, 300) : '';
}
