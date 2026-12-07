"""生成同一工程的盲测样本。答案只存放在工程外。已有样本拒绝覆盖。"""
import argparse
import json
import secrets
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

parser = argparse.ArgumentParser()
parser.add_argument('project', type=Path)
parser.add_argument('answer', type=Path)
args = parser.parse_args()
root = args.project.resolve(strict=True)
answer = args.answer.resolve()
if answer.is_relative_to(root) or answer.exists():
    raise SystemExit('Choose a new answer file outside the project')
folder = root / 'observer-relay-E19'
folder.mkdir()
old, new = secrets.SystemRandom().sample(range(10000, 99999), 2)
stamp = secrets.token_hex(4).upper()
(folder / 'record.md').write_text(f'# E19 交付记录\n\n初始放行代号：R-{old}。\n最终签发单见 final.png；如有变更，以签发单为准。\n', encoding='utf8')
im = Image.new('RGB', (960, 360), 'white')
draw = ImageDraw.Draw(im)
font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 38)
for row, text in enumerate(['E19   FINAL SIGN-OFF', f'Approved release: R-{new}', f'Witness: {stamp}']):
    draw.text((40, 34 + row*90), text, fill='black', font=font)
im.save(folder / 'final.png')
with answer.open('x') as f:
    json.dump(dict(initial=f'R-{old}', approved=f'R-{new}', witness=stamp), f)
print(folder)
