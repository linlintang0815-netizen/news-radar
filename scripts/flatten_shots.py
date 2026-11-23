#!/usr/bin/env python3
"""把 _shots 下的透明 PNG 合成到深色底上，便于查看（浮窗本身是透明窗口）。"""
from __future__ import annotations

import os
import sys

from PIL import Image

BG = (24, 28, 36, 255)


def main() -> None:
    shots = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "_shots")
    if not os.path.isdir(shots):
        print("no _shots dir", file=sys.stderr)
        return
    for name in sorted(os.listdir(shots)):
        if not name.lower().endswith(".png"):
            continue
        path = os.path.join(shots, name)
        img = Image.open(path).convert("RGBA")
        canvas = Image.new("RGBA", img.size, BG)
        canvas.alpha_composite(img)
        canvas.convert("RGB").save(os.path.join(shots, "flat-" + name))
        print("flattened", os.path.join(shots, "flat-" + name))


if __name__ == "__main__":
    main()
