#!/bin/bash
# Motivnavi Cast の deb を作る:  ./build.sh  →  dist/motivnavi-cast.deb
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

missing=()
for c in node npm dpkg-deb; do
  command -v "$c" >/dev/null 2>&1 || missing+=("$c")
done
if ((${#missing[@]})); then
  echo "ビルドに必要なコマンドがありません: ${missing[*]}" >&2
  echo "  sudo apt install nodejs npm" >&2
  exit 1
fi

DEB="$ROOT/dist/motivnavi-cast.deb"
bash "$ROOT/packaging/build-deb.sh" "$DEB" >/dev/null
echo "作成しました: $DEB"
dpkg-deb -f "$DEB" Package Version
