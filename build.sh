#!/bin/bash
# Motivnavi Cast の deb を作る:  ./build.sh  →  dist/motivnavi-cast.deb
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

# node / npm がなければ apt で自動インストールする
# （NodeSource 版の nodejs は npm を同梱しているので、足りないものだけ入れる）
pkgs=()
command -v node >/dev/null 2>&1 || pkgs+=(nodejs)
command -v npm  >/dev/null 2>&1 || pkgs+=(npm)
if ((${#pkgs[@]})); then
  if ! command -v apt-get >/dev/null 2>&1; then
    echo "${pkgs[*]} が見つかりません。手動でインストールしてください。" >&2
    exit 1
  fi
  SUDO=""
  [ "$(id -u)" -ne 0 ] && SUDO="sudo"
  echo "ビルドに必要な ${pkgs[*]} をインストールします..."
  $SUDO apt-get update
  $SUDO apt-get install -y "${pkgs[@]}"
fi

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "dpkg-deb が見つかりません（Debian / Ubuntu 系でビルドしてください）。" >&2
  exit 1
fi

DEB="$ROOT/dist/motivnavi-cast.deb"
bash "$ROOT/packaging/build-deb.sh" "$DEB" >/dev/null
echo "作成しました: $DEB"
dpkg-deb -f "$DEB" Package Version
