import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, which } from './proc.js';

/**
 * 他のアプリのウィンドウ（scrcpy / mpv）を最大化・全画面切替する。
 *  - KDE Plasma（KWin）: D-Bus 経由で KWin スクリプトを実行（Wayland / X11 の両方で動く）
 *  - それ以外の X11 環境: wmctrl があれば使う
 * 対象は pid（優先）かウィンドウタイトルの一部で指定する。
 */

let seq = 0;
let chain = Promise.resolve();

/** 同時に複数のスクリプトを走らせないよう直列化 */
function serial(fn) {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

const ACTIONS = {
  maximize: 'if (!w.fullScreen) w.setMaximize(true, true);',
  toggleFullscreen: 'w.fullScreen = !w.fullScreen; activate(w);',
  activate: 'activate(w);'
};

function kwinScript(match, action) {
  return `(function () {
  var M = ${JSON.stringify({ pid: match.pid || 0, title: match.title || '' })};
  function activate(w) {
    if (workspace.activeWindow !== undefined) workspace.activeWindow = w;
    else workspace.activeClient = w;
  }
  var list = workspace.windowList ? workspace.windowList() : workspace.clientList();
  for (var i = 0; i < list.length; i++) {
    var w = list[i];
    var hit = (M.pid && w.pid === M.pid) || (M.title && String(w.caption).indexOf(M.title) >= 0);
    if (!hit) continue;
    ${ACTIONS[action]}
  }
})();
`;
}

function dbus(objPath, method, ...args) {
  return run('dbus-send', ['--session', '--print-reply', '--dest=org.kde.KWin', objPath, method, ...args], { timeout: 5000 });
}

async function viaKwin(match, action) {
  if (!(await which('dbus-send'))) return false;
  const dir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  const name = `motivnavi-cast-${process.pid}-${++seq}`;
  const file = path.join(dir, `${name}.js`);
  fs.writeFileSync(file, kwinScript(match, action));
  try {
    const load = await dbus('/Scripting', 'org.kde.kwin.Scripting.loadScript', `string:${file}`, `string:${name}`);
    const id = /int32\s+(-?\d+)/.exec(load.stdout)?.[1];
    if (load.code !== 0 || id === undefined || Number(id) < 0) return false;
    // Plasma 6 は /Scripting/ScriptN、Plasma 5 は /N
    let r = await dbus(`/Scripting/Script${id}`, 'org.kde.kwin.Script.run');
    if (r.code !== 0) r = await dbus(`/${id}`, 'org.kde.kwin.Script.run');
    await new Promise((res) => setTimeout(res, 300));
    await dbus('/Scripting', 'org.kde.kwin.Scripting.unloadScript', `string:${name}`);
    return r.code === 0;
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

async function viaWmctrl(match, action) {
  if (!match.title || !process.env.DISPLAY) return false;
  const wmctrl = await which('wmctrl');
  if (!wmctrl) return false;
  const args = {
    maximize: ['-r', match.title, '-b', 'add,maximized_vert,maximized_horz'],
    toggleFullscreen: ['-r', match.title, '-b', 'toggle,fullscreen'],
    activate: ['-a', match.title]
  }[action];
  const r = await run(wmctrl, args, { timeout: 5000 });
  if (r.code === 0 && action === 'toggleFullscreen') await run(wmctrl, ['-a', match.title], { timeout: 5000 });
  return r.code === 0;
}

function control(match, action) {
  return serial(async () => (await viaKwin(match, action).catch(() => false)) || viaWmctrl(match, action).catch(() => false));
}

/** ウィンドウを最大化（全画面のときは何もしない） */
export const maximizeWindow = (match) => control(match, 'maximize');
/** 全画面表示を切り替えて前面に出す */
export const toggleFullscreenWindow = (match) => control(match, 'toggleFullscreen');
/** 前面に出す */
export const activateWindow = (match) => control(match, 'activate');
