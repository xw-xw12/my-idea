#!/usr/bin/env python3
"""从 assets/logo.png（定稿源文件，H1 代码括号）生成 src-tauri/icons/ 全套图标。

换 logo 时只替换 assets/logo.png（1024x1024），再跑：python scripts/make-icon.py
需要 Pillow（pip install Pillow）。logo.png 缺失时才回退渲染 assets/logo.svg，
再缺失才用 Pillow 按同设计绘制占位版。
"""
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
SVG = ROOT / "assets" / "logo.svg"
PNG = ROOT / "assets" / "logo.png"
OUT = ROOT / "src-tauri" / "icons"
OUT.mkdir(parents=True, exist_ok=True)
S = 1024


def render_from_svg():
    import cairosvg  # 可选依赖
    png = cairosvg.svg2png(url=str(SVG), output_width=S, output_height=S)
    import io
    from PIL import Image
    return Image.open(io.BytesIO(png)).convert("RGBA")


def draw_placeholder():
    from PIL import Image, ImageDraw
    # 紫 (#7c3aed) 到蓝 (#2563eb) 对角渐变
    top, bottom = (124, 58, 237), (37, 99, 235)
    grad = Image.new("RGB", (S, S))
    px = grad.load()
    for y in range(S):
        for x in range(0, S, 4):  # 步进填充再缩放平滑，够快
            t = (x + y) / (2 * S)
            c = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
            for dx in range(4):
                if x + dx < S:
                    px[x + dx, y] = c
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([32, 32, S - 32, S - 32], radius=200, fill=255)
    img.paste(grad, (0, 0), mask)
    d = ImageDraw.Draw(img)
    # 白色代码括号 </>（编程，不是终端提示符）
    d.line([(400, 300), (240, 512), (400, 724)], fill=(255, 255, 255, 255), width=72, joint="curve")
    d.line([(624, 300), (784, 512), (624, 724)], fill=(255, 255, 255, 255), width=72, joint="curve")
    for x, y in [(400, 300), (240, 512), (400, 724), (624, 300), (784, 512), (624, 724)]:
        d.ellipse([x - 36, y - 36, x + 36, y + 36], fill=(255, 255, 255, 255))
    # 绿色提交节点
    d.ellipse([512 - 87, 512 - 87, 512 + 87, 512 + 87], fill=(255, 255, 255, 255))
    d.ellipse([512 - 74, 512 - 74, 512 + 74, 512 + 74], fill=(34, 197, 94, 255))
    return img


def main():
    from PIL import Image
    if PNG.exists():
        img = Image.open(PNG).convert("RGBA").resize((S, S), Image.LANCZOS)
        print("source:", PNG)
    else:
        try:
            img = render_from_svg()
            print("rendered from", SVG)
        except Exception as e:
            print(f"logo.png 缺失且 cairosvg 不可用（{e}），用 Pillow 绘制同设计占位版")
            img = draw_placeholder()
    img.save(OUT / "icon.png")
    for name, size in [("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256),
                       ("256x256.png", 256), ("512x512.png", 512)]:
        img.resize((size, size), Image.LANCZOS).save(OUT / name)
    img.save(OUT / "icon.ico", format="ICO",
             sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    img.save(OUT / "icon.icns", format="ICNS")
    print("icons written to", OUT)


if __name__ == "__main__":
    main()
