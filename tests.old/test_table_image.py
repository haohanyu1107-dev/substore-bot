"""table_image 渲染器回归：彩色国旗 + 浅色版式（在 VPS 上跑）。

重点护栏：
1. 国旗必须渲染成彩色——NotoColorEmoji 是点阵字体，只接受 109 号字，
   必须走「109 渲染 + 缩放贴图」路线，直接传小字号会 OSError。
2. 版式：无表头底色、无竖线网格、只有横向行线。
"""
import json
import subprocess
import sys
from pathlib import Path

PY = "/opt/substore-bot/table_image.py"
OUT = "/tmp/ti_test.png"

payload = {
    "title": "渲染回归",
    "meta": "2 个节点",
    "summary": "直连 2",
    "footer": "测试页脚",
    "page": "",
    "sections": [{
        "label": "入口",
        "headers": ["节点", "入口 IP", "入口地区"],
        "widths": [164, 140, 120],
        "maxLines": [2, 2, 2],
        "rows": [
            ["\U0001F1ED\U0001F1F0 香港 01", "1.1.1.1", "香港"],
            ["\U0001F1FA\U0001F1F8 美国 02", "2.2.2.2", "美国"],
        ],
    }],
}

PASS = FAIL = 0


def ck(cond, label, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  PASS", label)
    else:
        FAIL += 1
        print("  FAIL", label, extra)


r = subprocess.run([sys.executable, PY, OUT], input=json.dumps(payload, ensure_ascii=False),
                   text=True, capture_output=True, timeout=30)
ck(r.returncode == 0, "渲染成功", r.stderr[-300:])
ck(Path(OUT).exists(), "输出文件存在")

from PIL import Image  # noqa: E402

img = Image.open(OUT).convert("RGB")
colors = img.getcolors(maxcolors=2_000_000) or []
sat = [c for c in colors if max(c[1]) - min(c[1]) > 60]
ck(len(sat) >= 3, "图中有彩色像素（国旗已彩色渲染）", "饱和色阶数 %d" % len(sat))
reds = [c for c in colors if c[1][0] > 150 and c[1][1] < 90 and c[1][2] < 90]
ck(len(reds) >= 1, "存在红色（香港/美国旗）", "红色阶 %d" % len(reds))

head_bg = [c for c in colors if c[1] == (238, 242, 247)]
ck(not head_bg, "无旧表头底色 #eef2f7", "命中 %d" % len(head_bg))
greys = [c for c in colors if c[1] == (229, 231, 235)]
ck(len(greys) >= 1, "有浅灰横向行线 #e5e7eb", "命中 %d" % len(greys))

print("\n=== table_image: %d passed, %d failed ===" % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
