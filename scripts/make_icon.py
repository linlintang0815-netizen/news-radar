#!/usr/bin/env python3
"""生成 Windows 图标（build/icon.ico 与 build/tray.ico）。

设计：深蓝底 + 白色「选」字（找不到中文字体时退化为向上箭头）。
仅使用 Pillow，无其它依赖。
"""
from __future__ import annotations

import os
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, "build")

BG = (15, 23, 42, 255)        # slate-900
BG_EDGE = (30, 41, 59, 255)   # slate-800
FG = (255, 255, 255, 255)
UP = (74, 222, 128, 255)      # 绿（A股习惯：涨）

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\msyh.ttf",
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\simsun.ttc",
]


def rounded(draw: ImageDraw.ImageDraw, size: int, radius: int) -> None:
    draw.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=BG, outline=BG_EDGE, width=max(1, size // 64))


def draw_glyph(size: int) -> Image.Image:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    rounded(d, size, max(2, size // 5))

    font = None
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            try:
                font = ImageFont.truetype(path, int(size * 0.62))
                break
            except Exception:
                font = None
    if font is not None:
        try:
            bbox = d.textbbox((0, 0), "选", font=font)
            w, h = bbox[2] - bbox[0], bbox[3] - bbox[1]
            d.text(((size - w) / 2 - bbox[0], (size - h) / 2 - bbox[1]), "选", font=font, fill=FG)
            return img
        except Exception:
            pass

    # 退化：向上箭头
    cx = size / 2
    tip = size * 0.16
    half = size * 0.28
    stem_w = size * 0.14
    d.polygon([(cx, tip), (cx + half, size * 0.52), (cx - half, size * 0.52)], fill=UP)
    d.rectangle([cx - stem_w / 2, size * 0.5, cx + stem_w / 2, size * 0.82], fill=UP)
    return img


def main() -> None:
    os.makedirs(BUILD, exist_ok=True)
    full = [draw_glyph(s) for s in (256, 128, 64, 48, 32, 16)]
    full[0].save(os.path.join(BUILD, "icon.ico"), format="ICO", sizes=[(s, s) for s in (256, 128, 64, 48, 32, 16)])
    full[0].save(os.path.join(BUILD, "icon.png"), format="PNG")

    tray_imgs = [draw_glyph(s) for s in (32, 16)]
    tray_imgs[0].save(os.path.join(BUILD, "tray.ico"), format="ICO", sizes=[(32, 32), (16, 16)])
    print("wrote build/icon.ico build/icon.png build/tray.ico")


if __name__ == "__main__":
    main()
