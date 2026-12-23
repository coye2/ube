# Draws Nagi's own button icons (native/icons/<name>.png, 128x128) with Pillow. Run by hand after changing the drawing: python3 tools/make-icons.py <font.ttf>
import sys, os, math
from PIL import Image, ImageDraw, ImageFont
S, K = 128, 4; font = sys.argv[1]; out = os.path.join(os.path.dirname(__file__), '..', 'native', 'icons'); os.makedirs(out, exist_ok=True)
INK, FACE, RIM = (24, 30, 38, 255), (46, 56, 68, 255), (214, 224, 232, 255)
def canvas(): im = Image.new('RGBA', (S * K, S * K), (0, 0, 0, 0)); return im, ImageDraw.Draw(im)
def save(im, n): im.resize((S, S), Image.LANCZOS).save(os.path.join(out, n + '.png'), optimize=True)
def text(d, t, size, fill, cx=64, cy=64):
    f = ImageFont.truetype(font, size * K); b = d.textbbox((0, 0), t, font=f)
    while b[2] - b[0] > 100 * K: size -= 2; f = ImageFont.truetype(font, size * K); b = d.textbbox((0, 0), t, font=f)
    d.text((cx * K - (b[0] + b[2]) / 2, cy * K - (b[1] + b[3]) / 2), t, font=f, fill=fill)
def coin(d, face=FACE, rim=RIM): d.ellipse([4 * K, 4 * K, 124 * K, 124 * K], fill=INK); d.ellipse([8 * K, 8 * K, 120 * K, 120 * K], fill=rim); d.ellipse([14 * K, 14 * K, 114 * K, 114 * K], fill=face)
def pill(d, box, r, face=FACE, rim=RIM): x0, y0, x1, y1 = [v * K for v in box]; d.rounded_rectangle([x0, y0, x1, y1], r * K, fill=INK); d.rounded_rectangle([x0 + 4 * K, y0 + 4 * K, x1 - 4 * K, y1 - 4 * K], (r - 4) * K, fill=rim); d.rounded_rectangle([x0 + 9 * K, y0 + 9 * K, x1 - 9 * K, y1 - 9 * K], max(2, r - 9) * K, fill=face)
W = (255, 255, 255, 255)
# letter buttons, coloured the way that controller family colours them
for n, t, c in [('xb_a', 'A', (70, 170, 80, 255)), ('xb_b', 'B', (214, 70, 62, 255)), ('xb_x', 'X', (52, 120, 210, 255)), ('xb_y', 'Y', (226, 170, 40, 255))]: im, d = canvas(); coin(d, c); text(d, t, 78, W); save(im, n)
def cross(d, c, w): d.line([40 * K, 40 * K, 88 * K, 88 * K], fill=c, width=w * K); d.line([88 * K, 40 * K, 40 * K, 88 * K], fill=c, width=w * K)
def tri(d, c, w): p = [(64, 32), (95, 86), (33, 86)]; p = [(x * K, y * K) for x, y in p]; d.line(p + p[:2], fill=c, width=w * K, joint='curve')
for n, f in [('ps_cross', lambda d: cross(d, (140, 180, 240, 255), 10)), ('ps_circle', lambda d: d.ellipse([36 * K, 36 * K, 92 * K, 92 * K], outline=(240, 120, 110, 255), width=10 * K)),
             ('ps_square', lambda d: d.rectangle([40 * K, 40 * K, 88 * K, 88 * K], outline=(236, 150, 200, 255), width=10 * K)), ('ps_triangle', lambda d: tri(d, (110, 214, 180, 255), 10))]: im, d = canvas(); coin(d); f(d); save(im, n)
for n, t in [('xb_lb', 'LB'), ('xb_rb', 'RB'), ('ps_l1', 'L1'), ('ps_r1', 'R1')]: im, d = canvas(); pill(d, (4, 32, 124, 96), 22); text(d, t, 48, W); save(im, n)
for n, t in [('xb_lt', 'LT'), ('xb_rt', 'RT'), ('ps_l2', 'L2'), ('ps_r2', 'R2')]: im, d = canvas(); pill(d, (12, 10, 116, 118), 38); text(d, t, 54, W); save(im, n)
for n, t in [('stick_l', 'L'), ('stick_r', 'R')]:
    im, d = canvas(); coin(d, INK); d.ellipse([28 * K, 28 * K, 100 * K, 100 * K], fill=RIM); d.ellipse([34 * K, 34 * K, 94 * K, 94 * K], fill=FACE); text(d, t, 46, W); save(im, n)
for n, t in [('stick_l_in', 'L'), ('stick_r_in', 'R')]:
    im, d = canvas(); coin(d, INK); d.ellipse([28 * K, 40 * K, 100 * K, 112 * K], fill=RIM); d.ellipse([34 * K, 46 * K, 94 * K, 106 * K], fill=FACE); text(d, t, 42, W, 64, 76); d.polygon([(52 * K, 18 * K), (76 * K, 18 * K), (64 * K, 34 * K)], fill=W); save(im, n)
for n, bars in [('menu', 3), ('view', 0)]:
    im, d = canvas(); coin(d)
    if bars: [d.rounded_rectangle([40 * K, y * K, 88 * K, (y + 7) * K], 3 * K, fill=W) for y in (44, 60, 76)]
    else: d.rectangle([38 * K, 42 * K, 72 * K, 68 * K], outline=W, width=6 * K); d.rectangle([54 * K, 56 * K, 90 * K, 84 * K], fill=FACE, outline=W, width=6 * K)
    save(im, n)
im, d = canvas(); 
for r, c in [((44, 6, 84, 122), INK), ((6, 44, 122, 84), INK), ((49, 11, 79, 117), RIM), ((11, 49, 117, 79), RIM), ((54, 16, 74, 112), FACE), ((16, 54, 112, 74), FACE)]: d.rounded_rectangle([v * K for v in r], 7 * K, fill=c)
save(im, 'dpad'); base = Image.open(os.path.join(out, 'dpad.png'))
for n, p in [('up', (54, 16, 74, 48)), ('down', (54, 80, 74, 112)), ('left', (16, 54, 48, 74)), ('right', (80, 54, 112, 74))]: im = base.copy(); ImageDraw.Draw(im).rectangle(p, fill=(255, 214, 96, 255)); im.save(os.path.join(out, 'dpad_' + n + '.png'), optimize=True)
# keyboard keys
KEY, TOP = (190, 198, 208, 255), (244, 246, 248, 255)
def key(n, t, wide=False):
    im, d = canvas(); x0, x1 = (2, 126) if wide else (12, 116); y0, y1 = (28, 104) if wide else (12, 116)
    d.rounded_rectangle([x0 * K, y0 * K, x1 * K, y1 * K], 18 * K, fill=INK); d.rounded_rectangle([(x0 + 4) * K, (y0 + 4) * K, (x1 - 4) * K, (y1 - 4) * K], 15 * K, fill=KEY); d.rounded_rectangle([(x0 + 9) * K, (y0 + 7) * K, (x1 - 9) * K, (y1 - 15) * K], 11 * K, fill=TOP)
    text(d, t, 34 if wide else 58, INK, 64, (y0 + y1) / 2 - 4); save(im, 'key_' + n)
for c in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789': key(c.lower(), c)
for n, t in [('up', '\u2191'), ('down', '\u2193'), ('left', '\u2190'), ('right', '\u2192')]: key(n, t)
for n, t in [('space', 'Space'), ('shift', 'Shift'), ('ctrl', 'Ctrl'), ('alt', 'Alt'), ('tab', 'Tab'), ('enter', 'Enter'), ('esc', 'Esc'), ('back', 'Back'), ('other', 'Key')]: key(n, t, True)
im, d = canvas(); [d.rounded_rectangle([v * K for v in b], 9 * K, fill=INK) or d.rounded_rectangle([(b[0] + 3) * K, (b[1] + 3) * K, (b[2] - 3) * K, (b[3] - 3) * K], 7 * K, fill=TOP) or text(d, t, 30, INK, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2) for b, t in [((43, 18, 85, 60), 'W'), ((0, 62, 42, 104), 'A'), ((43, 62, 85, 104), 'S'), ((86, 62, 128, 104), 'D')]]; save(im, 'key_wasd')
im, d = canvas(); [d.rounded_rectangle([v * K for v in b], 9 * K, fill=INK) or d.rounded_rectangle([(b[0] + 3) * K, (b[1] + 3) * K, (b[2] - 3) * K, (b[3] - 3) * K], 7 * K, fill=TOP) or text(d, t, 28, INK, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2) for b, t in [((43, 18, 85, 60), '\u2191'), ((0, 62, 42, 104), '\u2190'), ((43, 62, 85, 104), '\u2193'), ((86, 62, 128, 104), '\u2192')]]; save(im, 'key_arrows')
# m_<name>: the bare white sign the game puts on its own coloured buttons (64x64); w_<name>: the same on a wide shoulder button (128x64)
def sign(d, n):
    if n == 'ps_cross': d.line([30 * K, 30 * K, 98 * K, 98 * K], fill=W, width=18 * K); d.line([98 * K, 30 * K, 30 * K, 98 * K], fill=W, width=18 * K)
    elif n == 'ps_circle': d.ellipse([20 * K, 20 * K, 108 * K, 108 * K], outline=W, width=17 * K)
    elif n == 'ps_square': d.rectangle([24 * K, 24 * K, 104 * K, 104 * K], outline=W, width=16 * K)
    elif n == 'ps_triangle': p = [(64 * K, 22 * K), (110 * K, 102 * K), (18 * K, 102 * K)]; d.line(p + p[:2], fill=W, width=17 * K, joint='curve')
    elif n.startswith('dpad') or n in ('key_wasd', 'key_arrows', 'dpad'): d.rounded_rectangle([48 * K, 14 * K, 80 * K, 114 * K], 6 * K, fill=W); d.rounded_rectangle([14 * K, 48 * K, 114 * K, 80 * K], 6 * K, fill=W)
    elif n == 'menu': [d.rounded_rectangle([20 * K, y * K, 108 * K, (y + 16) * K], 6 * K, fill=W) for y in (24, 56, 88)]
    elif n == 'view': d.rectangle([14 * K, 24 * K, 80 * K, 72 * K], outline=W, width=12 * K); d.rectangle([48 * K, 54 * K, 114 * K, 104 * K], outline=W, width=12 * K)
    else:
        t = n.split('_', 1)[1].upper(); t = {'STICK_L': 'L', 'L': 'L', 'R': 'R', 'L_IN': 'L3', 'R_IN': 'R3', 'UP': '\u2191', 'DOWN': '\u2193', 'LEFT': '\u2190', 'RIGHT': '\u2192', 'SPACE': 'Spc', 'SHIFT': 'Shf', 'CTRL': 'Ctl', 'ENTER': 'Ent', 'BACK': 'Bk', 'OTHER': 'Key', 'TAB': 'Tab', 'ALT': 'Alt', 'ESC': 'Esc'}.get(t, t)
        f = ImageFont.truetype(font, (118 if len(t) == 1 else 82 if len(t) == 2 else 62) * K); b = d.textbbox((0, 0), t, font=f); d.text((64 * K - (b[0] + b[2]) / 2, 64 * K - (b[1] + b[3]) / 2), t, font=f, fill=W)
for n in sorted(x[:-4] for x in os.listdir(out) if x[:2] not in ('m_', 'w_')):
    im, d = canvas(); sign(d, n); im.resize((64, 64), Image.LANCZOS).save(os.path.join(out, 'm_' + n + '.png'), optimize=True)
    wide = Image.new('RGBA', (S * K, S * K // 2), (0, 0, 0, 0)); e = ImageDraw.Draw(wide); e.rounded_rectangle([3 * K, 3 * K, 125 * K, 61 * K], 26 * K, fill=INK); e.rounded_rectangle([7 * K, 7 * K, 121 * K, 57 * K], 22 * K, fill=(126, 104, 176, 255))
    g = im.resize((54 * K, 54 * K), Image.LANCZOS); wide.paste(g, (37 * K, 5 * K), g); wide.resize((128, 64), Image.LANCZOS).save(os.path.join(out, 'w_' + n + '.png'), optimize=True)
