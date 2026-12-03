#!/usr/bin/python3
"""Motivnavi Cast ランチャー

  motivnavi-cast               本体（キャスト受信サーバー）を起動して操作ウィンドウを開く
  motivnavi-cast --background  本体だけ起動（ログイン時の自動起動用）
  motivnavi-cast --quit        本体を終了
"""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

APP_ID = "xyz.enoki.motivnavi.cast"
SERVER_MAIN = os.environ.get("MOTIVNAVI_CAST_SERVER", "/usr/lib/motivnavi-cast/server/main.js")
HOME = os.path.expanduser("~")
CONFIG_FILE = os.path.join(os.environ.get("XDG_CONFIG_HOME", os.path.join(HOME, ".config")), "motivnavi-cast", "config.json")
STATE_DIR = os.path.join(os.environ.get("XDG_STATE_HOME", os.path.join(HOME, ".local", "state")), "motivnavi-cast")


def ui_port():
    try:
        with open(CONFIG_FILE, encoding="utf-8") as f:
            return int(json.load(f).get("uiPort", 47811))
    except Exception:
        return 47811


PORT = ui_port()
BASE = f"http://127.0.0.1:{PORT}"


def ping():
    try:
        with urllib.request.urlopen(f"{BASE}/api/ping", timeout=1.5) as r:
            return json.load(r).get("app") == "motivnavi-cast"
    except Exception:
        return False


def post(path):
    req = urllib.request.Request(f"{BASE}{path}", data=b"{}", method="POST",
                                 headers={"Content-Type": "application/json", "X-Motivnavi-Cast": "1"})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.load(r)


def start_server():
    if ping():
        return True
    node = shutil.which("node") or shutil.which("nodejs")
    if not node:
        print("Node.js が見つかりません（sudo apt install nodejs）", file=sys.stderr)
        return False
    os.makedirs(STATE_DIR, exist_ok=True)
    log = open(os.path.join(STATE_DIR, "server.log"), "a", encoding="utf-8")
    subprocess.Popen([node, SERVER_MAIN], stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                     cwd=HOME, start_new_session=True)
    for _ in range(150):
        if ping():
            return True
        time.sleep(0.1)
    print(f"本体の起動を確認できませんでした。ログ: {os.path.join(STATE_DIR, 'server.log')}", file=sys.stderr)
    return False


def open_window():
    try:
        import gi
        gi.require_version("Gtk", "3.0")
        try:
            gi.require_version("WebKit2", "4.1")
        except ValueError:
            gi.require_version("WebKit2", "4.0")
        # Wayland の app_id は GTK3 では「プログラム名」から決まる。そのままだと
        # motivnavi_cast.py になり、KDE が .desktop を見つけられずに W アイコンになる。
        # Gtk を読み込む（＝初期化する）前に、.desktop のファイル名と同じ ID にしておく。
        from gi.repository import GLib
        GLib.set_prgname(APP_ID)
        GLib.set_application_name("Motivnavi Cast")
        from gi.repository import Gtk, Gdk, WebKit2
    except Exception as e:  # GTK/WebKit が無い環境ではブラウザで開く
        print(f"WebKitGTK を使えないためブラウザで開きます: {e}", file=sys.stderr)
        import webbrowser
        webbrowser.open(f"{BASE}/")
        return 0

    class App(Gtk.Application):
        def __init__(self):
            super().__init__(application_id=APP_ID)
            self.win = None

        def do_activate(self):
            if self.win:
                self.win.present()
                return
            win = Gtk.ApplicationWindow(application=self, title="Motivnavi Cast")
            win.set_icon_name("motivnavi-cast")
            win.set_default_size(1100, 720)
            # タブレットなど小さい画面では最大化
            display = Gdk.Display.get_default()
            monitor = display.get_primary_monitor() or display.get_monitor(0) if display else None
            if monitor and monitor.get_geometry().width <= 1440:
                win.maximize()
            view = WebKit2.WebView()
            view.set_background_color(Gdk.RGBA(0.06, 0.07, 0.09, 1))
            settings = view.get_settings()
            settings.set_enable_developer_extras(bool(os.environ.get("MOTIVNAVI_CAST_DEBUG")))
            # 外部リンクはブラウザで開く
            view.connect("decide-policy", self.on_policy)
            view.load_uri(f"{BASE}/")
            win.add(view)
            win.show_all()
            self.win = win

        def on_policy(self, view, decision, kind):
            if kind == WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION:
                uri = decision.get_navigation_action().get_request().get_uri()
                Gtk.show_uri_on_window(self.win, uri, Gdk.CURRENT_TIME)
                decision.ignore()
                return True
            return False

    return App().run([sys.argv[0]])


def main():
    args = sys.argv[1:]
    if "--quit" in args:
        if ping():
            post("/api/quit")
        return 0
    if not start_server():
        return 1
    if "--background" in args:
        return 0
    return open_window()


if __name__ == "__main__":
    sys.exit(main())
