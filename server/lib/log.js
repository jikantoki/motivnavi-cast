import { EventEmitter } from 'node:events';

/** アプリ全体のログ。直近の行をリングバッファで保持し、UIへ配信する。 */
class AppLog extends EventEmitter {
  constructor(max = 300) {
    super();
    this.max = max;
    this.lines = [];
  }

  write(level, source, ...msg) {
    const text = msg
      .map((m) => (m instanceof Error ? m.message : typeof m === 'object' ? safeJson(m) : String(m)))
      .join(' ')
      .slice(0, 2000);
    const line = { t: Date.now(), level, source, text };
    this.lines.push(line);
    if (this.lines.length > this.max) this.lines.shift();
    const stamp = new Date(line.t).toISOString();
    (level === 'error' ? console.error : console.log)(`${stamp} [${level}] [${source}] ${text}`);
    this.emit('line', line);
  }

  scoped(source) {
    return {
      error: (...m) => this.write('error', source, ...m),
      warn: (...m) => this.write('warn', source, ...m),
      info: (...m) => this.write('info', source, ...m),
      debug: (...m) => {
        if (process.env.MOTIVNAVI_CAST_DEBUG) this.write('debug', source, ...m);
      }
    };
  }
}

function safeJson(o) {
  try {
    return JSON.stringify(o);
  } catch {
    return String(o);
  }
}

export const appLog = new AppLog();
