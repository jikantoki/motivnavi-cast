"""Motivnavi シリーズのアイコン生成（Motivnavi OS のロゴを基準に作図）"""
import math
import sys
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

LABEL_SIZE = 15.2
BG = "#15191d"
WHITE = "#ffffff"

# Motivnavi OS ロゴの「M」（192px 原画から採寸 → 128 単位系）
M_POINTS = [(43.7, 31.3), (64, 47.3), (84.3, 31.3), (84.3, 68), (76.7, 70.7), (76.7, 48),
            (64, 58), (51.3, 48), (51.3, 70.7), (43.7, 68)]


def m_path(scale=1.0, cx=64, cy=51):
    pts = [((x - 64) * scale + cx, (y - 51) * scale + cy) for x, y in M_POINTS]
    return "M" + " L".join(f"{x:.2f},{y:.2f}" for x, y in pts) + " Z"


def text_path(text, font_file, size, cx, baseline, tracking=0.0):
    """文字列をアウトライン化して SVG path を返す（中央揃え）"""
    font = TTFont(font_file)
    gs = font.getGlyphSet()
    cmap = font.getBestCmap()
    upm = font["head"].unitsPerEm
    s = size / upm
    hmtx = font["hmtx"]
    names = [cmap[ord(c)] for c in text]
    widths = [hmtx[n][0] * s + tracking for n in names]
    total = sum(widths) - tracking
    x = cx - total / 2
    d = []
    for n, w in zip(names, widths):
        pen = SVGPathPen(gs)
        tpen = TransformPen(pen, (s, 0, 0, -s, x, baseline))
        gs[n].draw(tpen)
        d.append(pen.getCommands())
        x += w
    return " ".join(d)


def arcs(cx, cy, radii, spread_deg, width, color):
    """(cx,cy) から上向きに広がる電波の弧"""
    out = []
    a0 = math.radians(-90 - spread_deg)
    a1 = math.radians(-90 + spread_deg)
    for r in radii:
        x0, y0 = cx + r * math.cos(a0), cy + r * math.sin(a0)
        x1, y1 = cx + r * math.cos(a1), cy + r * math.sin(a1)
        out.append(f'<path d="M{x0:.2f},{y0:.2f} A{r},{r} 0 0 1 {x1:.2f},{y1:.2f}" fill="none" '
                   f'stroke="{color}" stroke-width="{width}" stroke-linecap="round"/>')
    return "\n  ".join(out)


def svg(body, size=128):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="{size}" height="{size}">\n'
            f'  <rect width="128" height="128" fill="{BG}"/>\n  {body}\n</svg>\n')


def build(accent, label, variant):
    font = "/usr/share/fonts/opentype/inter/Inter-Regular.otf"
    if variant == "logo":  # Motivnavi OS と同じ構成（マーク＋名前）
        body = [
            arcs(64, 46.5, [9, 16], 34, 4.2, accent),
            f'<path d="{m_path()}" fill="{WHITE}"/>',
            f'<path d="{text_path(label, font, LABEL_SIZE, 64, 97.5, 0.0)}" fill="{WHITE}"/>',
        ]
    else:  # 小さいサイズ用（マークのみ、大きめ）
        k = 1.32
        body = [
            arcs(64, 64 + (47.3 - 51) * k - 1.5, [9 * k, 16 * k], 34, 4.2 * k, accent),
            f'<path d="{m_path(k, 64, 70)}" fill="{WHITE}"/>',
        ]
    return svg("\n  ".join(body))


if __name__ == "__main__":
    accent = sys.argv[1] if len(sys.argv) > 1 else "#35c9b8"
    out = sys.argv[2] if len(sys.argv) > 2 else "."
    open(f"{out}/motivnavi-cast.svg", "w").write(build(accent, "MotiVnavi Cast", "logo"))
    open(f"{out}/motivnavi-cast-mark.svg", "w").write(build(accent, "", "mark"))
    # 比較用：OS ロゴの再現
    open(f"{out}/motivnavi-os-recreated.svg", "w").write(
        svg(f'<path d="{m_path()}" fill="{WHITE}"/>\n  '
            f'<path d="{text_path("MotiVnavi OS", "/usr/share/fonts/opentype/inter/Inter-Regular.otf", 16.4, 64, 97.5, 0.0)}" fill="{WHITE}"/>'))
