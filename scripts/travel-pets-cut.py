"""把 xAI 生成的 2 帧 sprite 切成单帧并抠白底为透明 PNG
输入: travel-kit/assets/pets/raw/*.png (1280x720, 左右两帧)
输出: travel-kit/assets/pets/{name}-open.png / {name}-blink.png
"""
import os, sys
from PIL import Image, ImageDraw, ImageFilter

RAW = 'D:/BlackGoatEgg/travel-kit/assets/pets/raw'
OUT = 'D:/BlackGoatEgg/travel-kit/assets/pets'
MAX_W = 480  # 输出最大宽度（显示尺寸 2x DPR 足够）

def split_panels(img):
    w, h = img.size
    return img.crop((0, 0, w // 2, h)), img.crop((w // 2, 0, w, h))

def remove_white(img, thresh=60):
    """从边缘 flood fill 白色背景（保护熊猫白色毛），转透明。"""
    img = img.convert('RGB')
    w, h = img.size
    seeds = [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1),
             (w // 2, 0), (w // 2, h - 1), (0, h // 2), (w - 1, h // 2),
             (w // 4, 0), (3 * w // 4, 0), (w // 4, h - 1), (3 * w // 4, h - 1)]
    fill = (255, 0, 255)
    for p in seeds:
        ImageDraw.floodfill(img, p, fill, thresh=thresh)
    alpha = Image.new('L', img.size, 255)
    px_img, px_a = img.load(), alpha.load()
    for y in range(h):
        for x in range(w):
            if px_img[x, y] == fill:
                px_a[x, y] = 0
    alpha = alpha.filter(ImageFilter.MinFilter(3))  # 吃掉 JPEG 白边
    out = img.convert('RGBA')
    out.putalpha(alpha)
    return out

def union_bbox(*imgs):
    box = None
    for im in imgs:
        b = im.getchannel('A').getbbox()
        if not b:
            continue
        box = b if box is None else (min(box[0], b[0]), min(box[1], b[1]),
                                     max(box[2], b[2]), max(box[3], b[3]))
    return box

def process(raw_name, out_name):
    img = Image.open(os.path.join(RAW, raw_name + '.png'))
    f_open, f_blink = split_panels(img)
    f_open, f_blink = remove_white(f_open), remove_white(f_blink)
    box = union_bbox(f_open, f_blink)
    pad = 8
    box = (max(0, box[0] - pad), max(0, box[1] - pad),
           min(f_open.width, box[2] + pad), min(f_open.height, box[3] + pad))
    results = []
    for frame, suffix in ((f_open, 'open'), (f_blink, 'blink')):
        crop = frame.crop(box)
        if crop.width > MAX_W:
            nh = round(crop.height * MAX_W / crop.width)
            crop = crop.resize((MAX_W, nh), Image.LANCZOS)
        out_path = os.path.join(OUT, f'{out_name}-{suffix}.png')
        crop.save(out_path, optimize=True)
        results.append((out_path, crop.size, os.path.getsize(out_path) // 1024))
    for r in results:
        print(f'{r[0]}  {r[1][0]}x{r[1][1]}  {r[2]}KB')

if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    jobs = {
        'parrot-v1': 'parrot',
        'panda-v1': 'panda',
        'hero-v1': 'hero',
        'scene-vault': 'scene-vault',
        'scene-tax': 'scene-tax',
        'scene-toll': 'scene-toll',
    }
    for raw_name, out_name in jobs.items():
        print('---', raw_name)
        process(raw_name, out_name)
