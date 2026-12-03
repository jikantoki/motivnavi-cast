import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'motivnavi-cast.desktop');

export function isAutostartEnabled() {
  return fs.existsSync(FILE);
}

/** ログイン時にバックグラウンド（ウィンドウなし）でキャスト受信を起動する */
export function setAutostart(enabled) {
  if (enabled) {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(
      FILE,
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Motivnavi Cast (バックグラウンド)',
        'Comment=YouTube キャスト受信を起動します',
        'Exec=motivnavi-cast --background',
        'Icon=motivnavi-cast',
        'X-GNOME-Autostart-enabled=true',
        'NoDisplay=true',
        ''
      ].join('\n')
    );
  } else if (fs.existsSync(FILE)) {
    fs.unlinkSync(FILE);
  }
}
