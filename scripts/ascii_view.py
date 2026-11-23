"""截屏 / 看图辅助：把任意图片转成 ASCII（灰度 + 彩色），让无图模型也能判断布局。

用法:
  python scripts\grab_screen.py <输出png> [left top w h]   截屏（不给区域就全屏幕）
  python scripts\ascii_view.py <图片...>                     ASCII 渲染
"""
import sys
from PIL import Image, ImageGrab

RAMP = " .:-=+*#%@"


def ascii_gray(im, cols=100):
    w, h = im.size
    rows = max(1, int(h * cols / w * 0.5))
    sm = im.resize((cols, rows))
    px = sm.load()
    out = [f"== {im.size[0]}x{im.size[1]} -> {cols}x{rows}"]
    for y in range(rows):
        line = ""
        for x in range(cols):
            r, g, b = px[x, y][:3]
            lum = (r * 299 + g * 587 + b * 114) // 1000
            line += RAMP[min(9, lum * 10 // 256)]
        out.append(line)
    return "\n".join(out)


def ascii_color(im, cols=100):
    """R=偏红 G=偏绿 B=偏蓝 W=亮 .=暗，用来辨认红涨绿跌。"""
    w, h = im.size
    rows = max(1, int(h * cols / w * 0.5))
    sm = im.resize((cols, rows))
    px = sm.load()
    out = [f"-- color {im.size[0]}x{im.size[1]} -> {cols}x{rows}"]
    for y in range(rows):
        line = ""
        for x in range(cols):
            r, g, b = px[x, y][:3]
            lum = (r * 299 + g * 587 + b * 114) // 1000
            if lum < 40:
                line += "."
            elif r > g + 30 and r > b + 30:
                line += "R"
            elif g > r + 20 and g > b + 20:
                line += "G"
            elif b > r + 25 and b > g + 25:
                line += "B"
            elif lum > 200:
                line += "#"
            else:
                line += "-"
        out.append(line)
    return "\n".join(out)


if __name__ == "__main__":
    if sys.argv[1] == "grab":
        out = sys.argv[2]
        if len(sys.argv) >= 7:
            box = tuple(int(v) for v in sys.argv[3:7])
            im = ImageGrab.grab(bbox=box)
        else:
            im = ImageGrab.grab()
        im.save(out)
        print(f"saved {out} {im.size}")
    else:
        for p in sys.argv[1:]:
            im = Image.open(p).convert("RGB")
            print(ascii_gray(im))
            print(ascii_color(im))
            print()
