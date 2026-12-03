#!/bin/bash
# Motivnavi Cast の deb パッケージを作る:  ./packaging/build-deb.sh [出力先.deb]
# 通常はリポジトリ直下の ./build.sh から呼ぶ（dist/motivnavi-cast.deb を作る）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require('$ROOT/server/package.json').version")"
PKG="motivnavi-cast_${VERSION}_all"
OUT="$ROOT/dist"
STAGE="$OUT/$PKG"
DEB="${1:-$OUT/$PKG.deb}"
mkdir -p "$(dirname "$DEB")"

rm -rf "$STAGE"
mkdir -p "$STAGE/DEBIAN" "$STAGE/usr/bin" "$STAGE/usr/lib/motivnavi-cast/server" \
         "$STAGE/usr/share/applications" "$STAGE/usr/share/icons/hicolor/scalable/apps" \
         "$STAGE/usr/share/doc/motivnavi-cast"

# サーバー本体（Node.js）
cp -r "$ROOT/server/main.js" "$ROOT/server/package.json" "$ROOT/server/package-lock.json" \
      "$ROOT/server/lib" "$ROOT/server/public" "$STAGE/usr/lib/motivnavi-cast/server/"
(cd "$STAGE/usr/lib/motivnavi-cast/server" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null)
# 不要ファイルを削ってサイズを減らす
find "$STAGE/usr/lib/motivnavi-cast/server/node_modules" \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.ts.map' \
     -o -name '*.md' -o -name '*.markdown' -o -name 'CHANGELOG*' -o -name '.eslintrc*' -o -name '.npmignore' -o -name '.travis.yml' \) -type f -delete
find "$STAGE/usr/lib/motivnavi-cast/server/node_modules" -type d \( -name test -o -name tests -o -name example -o -name examples -o -name docs \) -prune -exec rm -rf {} +

# ランチャー
install -m 755 "$ROOT/launcher/motivnavi_cast.py" "$STAGE/usr/lib/motivnavi-cast/motivnavi_cast.py"
install -m 755 "$ROOT/packaging/motivnavi-cast.sh" "$STAGE/usr/bin/motivnavi-cast"

# デスクトップ統合
install -m 644 "$ROOT/packaging/motivnavi-cast.desktop" "$STAGE/usr/share/applications/xyz.enoki.motivnavi.cast.desktop"
install -m 644 "$ROOT/packaging/icons/motivnavi-cast.svg" "$STAGE/usr/share/icons/hicolor/scalable/apps/motivnavi-cast.svg"
# 小さいサイズは文字を省いたマーク版（16〜48px）、大きいサイズはロゴ版
for s in 16 22 24 32 48 64 128 256 512; do
  install -D -m 644 "$ROOT/packaging/icons/motivnavi-cast-$s.png" "$STAGE/usr/share/icons/hicolor/${s}x${s}/apps/motivnavi-cast.png"
done
install -m 644 "$ROOT/README.md" "$STAGE/usr/share/doc/motivnavi-cast/README.md"
install -m 644 "$ROOT/packaging/copyright" "$STAGE/usr/share/doc/motivnavi-cast/copyright"

# 権限を整える
find "$STAGE/usr" -type d -exec chmod 755 {} +
find "$STAGE/usr/lib/motivnavi-cast/server" -type f -exec chmod 644 {} +

SIZE="$(du -sk "$STAGE/usr" | cut -f1)"
sed -e "s/@VERSION@/$VERSION/" -e "s/@SIZE@/$SIZE/" "$ROOT/packaging/control.in" > "$STAGE/DEBIAN/control"
install -m 755 "$ROOT/packaging/prerm" "$STAGE/DEBIAN/prerm"

dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$DEB" >/dev/null
rm -rf "$STAGE"
echo "$DEB"
