import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

/**
 * mpv を --idle で常駐させ、JSON IPC で操作するクライアント。
 * events: 'event' (mpv イベント), 'property' (name, value), 'exit' (code)
 */
export class MpvProcess extends EventEmitter {
  #proc = null;
  #sock = null;
  #buf = '';
  #reqId = 0;
  #pending = new Map();
  #observeId = 0;
  #starting = null;

  constructor({ mpvPath = 'mpv', args = [], log }) {
    super();
    this.mpvPath = mpvPath;
    this.args = args;
    this.log = log;
    const runtime = process.env.XDG_RUNTIME_DIR || os.tmpdir();
    this.socketPath = path.join(runtime, `motivnavi-cast-mpv-${process.pid}.sock`);
  }

  get running() {
    return !!this.#proc && !!this.#sock;
  }

  get pid() {
    return this.#proc?.pid || 0;
  }

  setArgs(args) {
    this.args = args;
  }

  /** 起動していなければ起動し、IPC 接続まで待つ */
  async ensure() {
    if (this.running) return;
    if (this.#starting) return this.#starting;
    this.#starting = this.#start().finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  async #start() {
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // なし
    }
    const args = ['--idle=yes', '--no-terminal', `--input-ipc-server=${this.socketPath}`, ...this.args];
    this.log?.info(`mpv 起動: ${this.mpvPath} ${args.join(' ')}`);
    const proc = spawn(this.mpvPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.#proc = proc;
    proc.stderr.on('data', (d) => {
      const s = String(d).trim();
      if (s) this.log?.debug(`mpv: ${s}`);
    });
    proc.on('error', (err) => {
      this.log?.error(`mpv を起動できません: ${err.message}`);
    });
    proc.on('exit', (code) => {
      this.log?.info(`mpv 終了 (code=${code})`);
      this.#cleanup();
      this.emit('exit', code);
    });

    // ソケットが現れるまで待って接続
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (this.#proc !== proc || proc.exitCode !== null) throw new Error('mpv が起動直後に終了しました');
      if (fs.existsSync(this.socketPath)) {
        try {
          await this.#connect();
          return;
        } catch {
          // リトライ
        }
      }
      await sleep(100);
    }
    proc.kill('SIGKILL');
    throw new Error('mpv の IPC に接続できませんでした');
  }

  #connect() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      sock.once('connect', () => {
        this.#sock = sock;
        sock.on('data', (d) => this.#onData(d));
        sock.on('close', () => {
          if (this.#sock === sock) this.#sock = null;
        });
        resolve();
      });
      sock.once('error', reject);
    });
  }

  #onData(chunk) {
    this.#buf += chunk.toString('utf8');
    let idx;
    while ((idx = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, idx);
      this.#buf = this.#buf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.request_id !== undefined && this.#pending.has(msg.request_id)) {
        const { resolve, reject, timer } = this.#pending.get(msg.request_id);
        clearTimeout(timer);
        this.#pending.delete(msg.request_id);
        if (msg.error === 'success') resolve(msg.data);
        else reject(new Error(msg.error));
      } else if (msg.event === 'property-change') {
        this.emit('property', msg.name, msg.data);
      } else if (msg.event) {
        this.emit('event', msg);
      }
    }
  }

  command(...cmd) {
    if (!this.#sock) return Promise.reject(new Error('mpv が起動していません'));
    const id = ++this.#reqId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`mpv コマンドがタイムアウト: ${cmd[0]}`));
      }, 10000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#sock.write(JSON.stringify({ command: cmd, request_id: id }) + '\n');
    });
  }

  async get(prop, fallback = null) {
    try {
      const v = await this.command('get_property', prop);
      return v ?? fallback;
    } catch {
      return fallback;
    }
  }

  set(prop, value) {
    return this.command('set_property', prop, value);
  }

  observe(prop) {
    return this.command('observe_property', ++this.#observeId, prop);
  }

  async quit() {
    if (!this.#proc) return;
    const proc = this.#proc;
    try {
      await this.command('quit');
    } catch {
      proc.kill('SIGTERM');
    }
  }

  #cleanup() {
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error('mpv が終了しました'));
    }
    this.#pending.clear();
    this.#sock?.destroy();
    this.#sock = null;
    this.#proc = null;
    this.#buf = '';
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // なし
    }
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
