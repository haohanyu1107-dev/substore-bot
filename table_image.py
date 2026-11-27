#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""入口/出口探测表格 → PNG（多段表格，单元格自动换行）

版式：参考 NS Bot 那种干净的浅色表格——无表头底色、只画横向行线、
行距宽松、彩色国旗 emoji。列多时整图偏宽，客户端里左右滑动查看。

输入：stdin 的 JSON
输出：argv[1] 指定的 PNG 路径

payload:
  title, meta, summary, footer, page
  sections: [{label, headers[], widths[], maxLines[], rows[][cell]}]
  cell = "text" | {"p": [["text", "#color"], ...]}
坐标按 BASE_W=900 逻辑宽度，内部乘 TABLE_SCALE（默认 2）。
"""
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

FONT_REG = os.environ.get("TABLE_FONT", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")
FONT_BOLD = os.environ.get("TABLE_FONT_BOLD", "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc")
FONT_SC_INDEX = int(os.environ.get("TABLE_FONT_INDEX", "2"))   # Noto Sans CJK SC
EMOJI_FONT = os.environ.get("TABLE_EMOJI_FONT", "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf")
SCALE = max(1, int(os.environ.get("TABLE_SCALE", "2")))

BASE_W = 900
MARGIN = 22
PAD_X = 12
PAD_Y = 9
LINE_H = 24
HEADER_H = 40
LABEL_H = 30
SECTION_GAP = 20
ROW_MIN_H = 40

INK = "#111827"
MUTED = "#6b7280"
LINE = "#e5e7eb"
LINE_STRONG = "#d1d5db"
BG = "#ffffff"

# NotoColorEmoji 是点阵字体，只接受 109 这一种字号 → 固定用 109 渲染后缩放贴图
EMOJI_NATIVE = 109
_emoji_font = None
_emoji_tile_cache: dict[str, Image.Image] = {}


def S(v):
    return int(round(v * SCALE))


def load_font(size, bold=False):
    path = FONT_BOLD if bold else FONT_REG
    return ImageFont.truetype(path, S(size), index=FONT_SC_INDEX)


def _emoji_font_get():
    global _emoji_font
    if _emoji_font is None:
        try:
            _emoji_font = ImageFont.truetype(EMOJI_FONT, EMOJI_NATIVE)
        except Exception:
            _emoji_font = False
    return _emoji_font or None


def emoji_tile(seq):
    """把一个 emoji 序列（含国旗、ZWJ 组合）渲染成透明底 RGBA 小图并缓存。"""
    if seq in _emoji_tile_cache:
        return _emoji_tile_cache[seq]
    ef = _emoji_font_get()
    if not ef:
        return None
    try:
        img = Image.new("RGBA", (EMOJI_NATIVE * max(1, len(seq)), EMOJI_NATIVE + 16), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        d.text((0, 0), seq, font=ef, embedded_color=True)
        box = img.getbbox()
        tile = img.crop(box) if box else img
    except Exception:
        return None
    if len(_emoji_tile_cache) > 200:
        _emoji_tile_cache.clear()
    _emoji_tile_cache[seq] = tile
    return tile


def draw_emoji(img, xy, seq, target_px):
    """把 emoji 等比缩放到 target_px 高后贴到 img 上。返回占用宽度。"""
    tile = emoji_tile(seq)
    if tile is None:
        return 0
    h = max(1, int(target_px))
    w = max(1, int(round(tile.width * h / tile.height)))
    resized = tile.resize((w, h), Image.LANCZOS)
    img.paste(resized, (int(xy[0]), int(xy[1])), resized)
    return w


def _cjk(ch):
    o = ord(ch)
    return (
        0x2E80 <= o <= 0xA4CF
        or 0xAC00 <= o <= 0xD7A3
        or 0xF900 <= o <= 0xFAFF
        or 0xFE30 <= o <= 0xFE6F
        or 0xFF00 <= o <= 0xFF60
        or 0xFFE0 <= o <= 0xFFE6
        or o >= 0x20000
    )


def _is_emoji(ch):
    o = ord(ch)
    return (
        0x1F1E6 <= o <= 0x1F1FF        # 区域指示符（国旗）
        or 0x1F300 <= o <= 0x1FAFF     # 常见 emoji
        or o in (0xFE0F, 0x200D)       # 变体选择符 / 零宽连接
    )


def _emoji_seq_at(text, i):
    """取出从 i 开始的一个完整 emoji 序列（国旗=2 个区域指示符；带 ZWJ/VS16 组合）。"""
    def is_ri(c):
        return 0x1F1E6 <= ord(c) <= 0x1F1FF

    if i + 1 < len(text) and is_ri(text[i]) and is_ri(text[i + 1]):
        seq = text[i:i + 2]
        j = i + 2
    else:
        seq = text[i]
        j = i + 1
    # 吸收 U+FE0F（变体选择符）与 ZWJ 组合
    while j < len(text):
        if ord(text[j]) == 0xFE0F:
            seq += text[j]
            j += 1
        elif ord(text[j]) == 0x200D and j + 1 < len(text):
            seq += text[j:j + 2]
            j += 2
        else:
            break
    return seq, j


def _split_runs(text):
    """把字符串切成 [(是否emoji, 片段)]。"""
    runs = []
    i = 0
    while i < len(text):
        if _is_emoji(text[i]):
            seq, j = _emoji_seq_at(text, i)
            if runs and runs[-1][0]:
                runs[-1][1] += seq
            else:
                runs.append([True, seq])
            i = j
        else:
            if runs and not runs[-1][0]:
                runs[-1][1] += text[i]
            else:
                runs.append([False, text[i]])
            i += 1
    return [(em, s) for em, s in runs]


def _emoji_w(seq, px):
    tile = emoji_tile(seq)
    if tile is None:
        return px
    return int(round(tile.width * px / tile.height))


def _run_width(text, font, px):
    """混排宽度：emoji 按等比缩放后的实际宽度算。"""
    w = 0
    for em, seg in _split_runs(text):
        if em:
            i = 0
            while i < len(seg):
                seq, i = _emoji_seq_at(seg, i)
                w += _emoji_w(seq, px)
        else:
            w += font.getlength(seg)
    return w


def _draw_rich(img, xy, text, font, fill, emoji_px):
    """绘制混排文本：普通字形用 CJK 字体，emoji 用彩色点阵贴图。"""
    d = ImageDraw.Draw(img)
    x, y = xy
    for em, seg in _split_runs(text):
        if em:
            i = 0
            while i < len(seg):
                seq, i = _emoji_seq_at(seg, i)
                w = draw_emoji(img, (x, y), seq, emoji_px)
                x += w if w else emoji_px
        else:
            d.text((x, y), seg, font=font, fill=fill)
            x += font.getlength(seg)


def _trim_ellipsis(line, font, width, px):
    while line and _run_width(line + "…", font, px) > width:
        line = line[:-1]
    return line + "…"


def wrap_text(text, font, width, px=None):
    """按像素宽度折行；ASCII 尽量在空格处断词。px=emoji 目标高度。"""
    text = "" if text is None else str(text)
    out = []
    for para in text.split("\n"):
        para = para.strip()
        if not para:
            continue
        cur = ""
        i = 0
        while i < len(para):
            if _is_emoji(para[i]):
                seq, j = _emoji_seq_at(para, i)
                ch = seq
            else:
                ch = para[i]
                j = i + 1
            if _run_width(cur + ch, font, px) <= width:
                cur += ch
                i = j
                continue
            if cur and ch.isascii() and " " in cur and not _cjk(para[i - 1]):
                cut = cur.rfind(" ")
                if cut > 0:
                    out.append(cur[:cut])
                    cur = cur[cut + 1:]
                    continue
            if cur:
                out.append(cur)
                cur = ""
                continue
            cur = ch
            i = j
        if cur:
            out.append(cur)
    return out or [""]


def cell_paras(cell):
    if isinstance(cell, dict):
        return [(str(t), c or INK) for t, c in cell.get("p", []) if str(t) != ""]
    return [(str(cell if cell is not None else ""), INK)]


def wrap_cell(cell, font, width, max_lines, px=None):
    """返回 [(line, color)]，超过 max_lines 用 … 截断。"""
    lines = []
    for text, color in cell_paras(cell):
        for line in wrap_text(text, font, width, px):
            lines.append((line, color))
    if not lines:
        return [("", INK)]
    if len(lines) > max_lines:
        lines = lines[:max_lines]
        last_text, last_color = lines[-1]
        lines[-1] = (_trim_ellipsis(last_text, font, width, px), last_color)
    return lines


def render(payload, out_path):
    title = payload.get("title", "")
    meta = payload.get("meta", "")
    summary = payload.get("summary", "")
    footer = payload.get("footer", "")
    page = payload.get("page", "")
    sections = payload.get("sections") or []

    f_title = load_font(25, True)
    f_meta = load_font(15)
    f_label = load_font(16, True)
    f_head = load_font(15, True)
    f_cell = load_font(16)
    f_small = load_font(13)
    emoji_px = S(17)

    margin, pad_x, pad_y = S(MARGIN), S(PAD_X), S(PAD_Y)
    line_h, header_h, label_h, gap = S(LINE_H), S(HEADER_H), S(LABEL_H), S(SECTION_GAP)
    base_w = S(BASE_W)

    title_lines = wrap_text(title, f_title, base_w - 2 * margin - S(60))[:2]
    meta_lines = wrap_text(meta, f_meta, base_w - 2 * margin)[:3]
    sum_lines = wrap_text(summary, f_meta, base_w - 2 * margin)[:4]
    footer_lines = wrap_text(footer, f_small, base_w - 2 * margin)[:3]

    # 预排版：整图宽度由最宽的一段决定（列多时图更宽，客户端里左右滑动）
    prepared = []
    for sec in sections:
        widths = [S(w) for w in sec.get("widths", [])]
        headers = sec.get("headers", [])
        max_lines = sec.get("maxLines", [3] * len(widths))
        rows = []
        for row in sec.get("rows", []):
            cells, heights = [], []
            for i, cell in enumerate(row):
                lines = wrap_cell(
                    cell, f_cell, widths[i] - 2 * pad_x,
                    max_lines[i] if i < len(max_lines) else 3, emoji_px)
                cells.append(lines)
                heights.append(max(len(lines) * line_h + 2 * pad_y, S(ROW_MIN_H)))
            rows.append((cells, max(heights) if heights else S(ROW_MIN_H)))
        prepared.append({
            "label": sec.get("label", ""),
            "widths": widths,
            "headers": headers,
            "rows": rows,
            "inner_w": sum(widths),
        })

    table_w = max([p["inner_w"] for p in prepared] + [S(720)])
    img_w = margin * 2 + table_w

    head_block = (
        len(title_lines) * S(34)
        + len(meta_lines) * S(22)
        + len(sum_lines) * S(22)
        + S(24)
    )
    table_h = 0
    for sec in prepared:
        table_h += (label_h if sec["label"] else 0) + header_h
        table_h += sum(h for _, h in sec["rows"]) + gap
    height = margin + head_block + table_h + len(footer_lines) * S(20) + S(16) + margin

    img = Image.new("RGB", (img_w, int(height)), BG)
    d = ImageDraw.Draw(img)

    # ── 标题区 ──
    y = margin
    for line in title_lines:
        d.text((margin, y), line, font=f_title, fill=INK)
        y += S(34)
    if page:
        pw = d.textlength(page, font=f_meta)
        d.text((img_w - margin - pw, margin + S(8)), page, font=f_meta, fill=MUTED)
    for line in meta_lines:
        d.text((margin, y), line, font=f_meta, fill=MUTED)
        y += S(22)
    for line in sum_lines:
        d.text((margin, y), line, font=f_meta, fill=INK)
        y += S(22)
    y += S(18)

    # ── 各段表格：无底色、只画横向行线（参考图那种浅色表）──
    for sec in prepared:
        widths = sec["widths"]
        inner_w = sec["inner_w"]
        if sec["label"]:
            d.text((margin, y), sec["label"], font=f_label, fill=INK)
            y += label_h

        table_top = y
        # 表头：不加底色，只在下方画一条稍粗的线
        x = margin
        for i, htxt in enumerate(sec["headers"]):
            d.text((x + pad_x, y + (header_h - S(20)) / 2), htxt, font=f_head, fill=MUTED)
            x += widths[i]
        y += header_h
        d.line([margin, y, margin + inner_w, y], fill=LINE_STRONG, width=max(1, S(1)))

        for cells, rh in sec["rows"]:
            x = margin
            for i, lines in enumerate(cells):
                th = len(lines) * line_h
                ty = y + (rh - th) / 2
                for line, color in lines:
                    _draw_rich(img, (x + pad_x, ty), line, f_cell, color, emoji_px)
                    ty += line_h
                x += widths[i]
            y += rh
            d.line([margin, y, margin + inner_w, y], fill=LINE, width=1)
        y += gap

    # ── 页脚 ──
    for line in footer_lines:
        d.text((margin, y), line, font=f_small, fill=MUTED)
        y += S(20)

    img.save(out_path, "PNG", optimize=True)
    return out_path


def main():
    if len(sys.argv) < 2:
        print("usage: table_image.py <out.png>", file=sys.stderr)
        return 2
    payload = json.load(sys.stdin)
    render(payload, sys.argv[1])
    print(sys.argv[1])
    return 0


if __name__ == "__main__":
    sys.exit(main())
