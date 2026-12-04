<p align="center">
  <img src="packaging/icons/motivnavi-cast-256.png" width="128" height="128" alt="Motivnavi Cast のアイコン">
</p>

# Motivnavi Cast

スマホのテザリングにつないだ Linux 機で、

- **YouTube / YouTube Music アプリからのキャストを受信して再生**（mpv + yt-dlp）
- **スマホ画面をミラーリングしてタッチ操作**（scrcpy、USB / Wi-Fi を切替）

ができるアプリです。Kubuntu / Ubuntu 向けの deb で配布します。

## スクリーンショット

| キャスト | ミラーリング | 設定 |
|:---:|:---:|:---:|
| <img src="docs/screenshots/cast.png" alt="キャスト画面：受信状態・テレビコード・再生中の動画" width="280"> | <img src="docs/screenshots/mirror.png" alt="ミラーリング画面：USB / Wi-Fi の切替と画質設定" width="280"> | <img src="docs/screenshots/settings.png" alt="設定画面：表示名・画質・起動設定" width="280"> |

## インストール

```sh
git clone https://github.com/jikantoki/motivnavi-cast.git
cd motivnavi-cast
./build.sh
sudo apt install ./dist/motivnavi-cast.deb
```

`./build.sh` で `dist/motivnavi-cast.deb` が作られます。ビルドに必要な nodejs / npm が入っていない場合は、自動でインストールします（sudo のパスワードを聞かれます）。

動作に必要なパッケージ（nodejs, mpv, scrcpy, adb, python3-gi, WebKitGTK）は、deb のインストール時に apt が自動で入れます。

起動はアプリメニューの「Motivnavi Cast」、または `motivnavi-cast` コマンド。

| コマンド | 動作 |
|---|---|
| `motivnavi-cast` | 本体を起動して操作ウィンドウを開く |
| `motivnavi-cast --background` | 本体だけ起動（ウィンドウなし） |
| `motivnavi-cast --quit` | 本体を終了 |

ウィンドウを閉じてもキャスト受信は動き続けます。

## キャスト受信

### はじめての接続（テレビコード）

テザリングでは、スマホ自身がアクセスポイントになるため、同じネットワークでの自動検出（DIAL）が効かない機種があります。初回は次の方法でリンクしてください。

1. Motivnavi Cast の「キャスト」タブに 12 桁のテレビコードが表示されます
2. スマホの YouTube アプリ → ［設定］→［テレビで見る］→［テレビコードでリンク］に入力
3. 以降はキャストボタンの一覧にこの機器（表示名）が出ます

### 自動検出（DIAL）

同じネットワーク上では、YouTube アプリのキャストボタンにそのまま表示されます（UDP 1900 / TCP 8099 を使用。ファイアウォールを有効にしている場合は許可してください）。

### 再生速度（0.5〜2倍）

スマホの YouTube アプリの［再生速度］から変更できます（0.25〜2倍）。「キャスト」タブの速度ボタン（0.5x〜2x）や、mpv ウィンドウの `[` `]` キーでも変えられ、どこで変えてもスマホ側に反映されます。
選んだ速度は次の動画にも引き継がれます（1x に戻すまで）。

※ yt-cast-receiver は速度変更に対応していないため、`server/lib/speed-bridge.js` でライブラリ内部をフックしています。yt-cast-receiver を更新したら動作を確認してください。

### yt-dlp について

YouTube の仕様変更で再生できなくなったら、「キャスト」タブの **［最新版に更新］** を押してください。
公式リリースを取得し、SHA-256 を照合して `~/.local/share/motivnavi-cast/bin/yt-dlp` に置きます（apt の yt-dlp より優先されます）。
2025.11 以降の yt-dlp は YouTube の処理に JavaScript ランタイムを使うため、Node.js 22 以上を推奨します。

## ミラーリング（scrcpy）

スマホ側で開発者向けオプションの **USB デバッグ** を有効にしておきます。

### USB

ケーブルでつなぎ、スマホに出る「USB デバッグを許可」を許可 → ［ミラーリング開始］。

### Wi-Fi（テザリング中）

テザリング中は **スマホの IP = この PC のデフォルトゲートウェイ** なので自動入力されます。

- **方法1（おすすめ）**：USB で一度つないで［USB 接続中のスマホを Wi-Fi モードに切替］。以後ケーブル不要（スマホ再起動まで有効）。
- **方法2**：Android 11 以降のワイヤレスデバッグでペアリング → 接続。
  ただし、ホットスポット中はワイヤレスデバッグをオンにできない機種が多いです。

Wi-Fi では 1280px / 4Mbps / 30fps 程度が安定します。

## 表示（全画面 / ウィンドウ）

動画再生とミラーリングは、既定では **ウィンドウを最大化** して開きます。
開いたあとは［全画面表示］ボタン（「キャスト」タブの再生ボタンの右、「ミラーリング」タブの停止ボタンの左）で切り替えられます。
最初から全画面で開きたい場合は、「設定」タブの **表示** で「全画面」を選んでください。

- 動画のウィンドウでは `F` キー（またはダブルクリック）、ミラーリングのウィンドウでは `Alt+F` でも切り替えられます
- ミラーリングのウィンドウの最大化・全画面切替は、KDE Plasma では KWin スクリプト（D-Bus）、その他の X11 環境では `wmctrl` があればそれを使います

## 設定ファイル

- 設定: `~/.config/motivnavi-cast/config.json`
- 受信機のセッション情報: `~/.local/share/motivnavi-cast/receiver-store.json`
- ログ: `~/.local/state/motivnavi-cast/server.log`

## 構成

```
launcher/motivnavi_cast.py   GTK + WebKitGTK のウィンドウ（本体の起動も担当）
server/main.js           本体（127.0.0.1:47811 で UI と API を提供）
server/lib/cast.js       キャスト受信（yt-cast-receiver：DIAL + テレビコード）
server/lib/mpv-player.js mpv を JSON IPC で操作するプレイヤー
server/lib/resolver.js   yt-dlp でストリーム URL を取得（URL が有効になる時刻まで待ってから mpv に渡す）
server/lib/speed-bridge.js スマホからの再生速度変更（setPlaybackSpeed）の受け渡し
server/lib/mirror.js     adb / scrcpy の制御
server/public/           画面（HTML/CSS/JS）
build.sh                 deb の作成（dist/motivnavi-cast.deb を出力）
packaging/build-deb.sh   deb の作成の本体（build.sh から呼ばれる）
```

ビルド: `./build.sh` → `dist/motivnavi-cast.deb` ができます（node / npm がなければ自動でインストール）。

## 注意

YouTube のキャストは非公開の Lounge API を使っています。YouTube 側の変更で、予告なく動かなくなる可能性があります。
本ソフトウェアは Google / YouTube とは関係ありません。
