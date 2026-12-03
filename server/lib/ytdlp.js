import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR } from './config.js';
import { which } from './proc.js';

const execFileP = promisify(execFile);

export const LOCAL_YTDLP = path.join(DATA_DIR, 'bin', 'yt-dlp');
const RELEASE_BASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download';

/** 使用する yt-dlp を決める。設定 > アプリ専用の最新版 > システム（apt）の順。 */
export async function resolveYtdlp(configuredPath) {
  if (configuredPath) return configuredPath;
  if (fs.existsSync(LOCAL_YTDLP)) return LOCAL_YTDLP;
  return (await which('yt-dlp')) || '';
}

export async function getYtdlpVersion(bin) {
  if (!bin) return '';
  try {
    const { stdout } = await execFileP(bin, ['--version'], { timeout: 20000 });
    return stdout.trim();
  } catch {
    return '';
  }
}

/** 2025.11.12 以降は YouTube の JS チャレンジに外部JSランタイムが必要（node を使う）。 */
export function needsJsRuntime(version) {
  const m = /^(\d{4})\.(\d{2})\.(\d{2})/.exec(version || '');
  if (!m) return false;
  return Number(m[1] + m[2] + m[3]) >= 20251112;
}

/** mpv の --ytdl-raw-options に渡す値 */
export function ytdlRawOptions(version) {
  if (!needsJsRuntime(version)) return '';
  return 'js-runtimes=node,remote-components=ejs:github';
}

/**
 * 公式リリース（Python zipapp 版。アーキテクチャ非依存）をダウンロードし、
 * SHA2-256SUMS と照合してからアプリ専用ディレクトリに配置する。
 * ユーザーがUIのボタンを押したときだけ実行される。
 */
export async function updateYtdlp(log) {
  const [binRes, sumRes] = await Promise.all([
    fetch(`${RELEASE_BASE}/yt-dlp`),
    fetch(`${RELEASE_BASE}/SHA2-256SUMS`)
  ]);
  if (!binRes.ok || !sumRes.ok) throw new Error(`ダウンロード失敗 (HTTP ${binRes.status}/${sumRes.status})`);
  const buf = Buffer.from(await binRes.arrayBuffer());
  const sums = await sumRes.text();
  const line = sums.split('\n').find((l) => /\s+\*?yt-dlp$/.test(l.trim()));
  if (!line) throw new Error('SHA2-256SUMS に yt-dlp の行が見つかりません');
  const expected = line.trim().split(/\s+/)[0].toLowerCase();
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (expected !== actual) throw new Error('チェックサムが一致しません（ダウンロードを破棄しました）');

  fs.mkdirSync(path.dirname(LOCAL_YTDLP), { recursive: true });
  const tmp = LOCAL_YTDLP + '.download';
  fs.writeFileSync(tmp, buf, { mode: 0o755 });
  fs.renameSync(tmp, LOCAL_YTDLP);
  const version = await getYtdlpVersion(LOCAL_YTDLP);
  log?.info(`yt-dlp を更新しました: ${version || '(バージョン取得失敗)'}`);
  return { path: LOCAL_YTDLP, version };
}
