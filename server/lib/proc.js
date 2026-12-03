import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** PATH から実行ファイルを探す */
export async function which(cmd) {
  if (!cmd) return '';
  if (cmd.includes('/')) return fs.existsSync(cmd) ? cmd : '';
  for (const dir of (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':')) {
    const p = path.join(dir, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // continue
    }
  }
  return '';
}

/** コマンドを実行し stdout/stderr/code を返す（失敗しても例外にしない） */
export function run(cmd, args, { timeout = 20000, env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, env: env ? { ...process.env, ...env } : process.env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err && typeof err.code !== 'number' ? err.message : ''
      });
    });
  });
}
