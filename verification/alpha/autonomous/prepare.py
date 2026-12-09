"""Create fresh, private desktop acceptance workspaces without changing a user's project."""
import subprocess
import tempfile
from pathlib import Path

base = Path(tempfile.mkdtemp(prefix='gg-acceptance-'))
plain = base / '结算单'
web = base / '取件台'
for folder in (plain, web):
    folder.mkdir(mode=0o700)

(plain / '流水.csv').write_text('编号,项目,类型,金额\nA1,纸张,收入,19.95\nA2,墨水,收入,9.90\nA3,纸张,退款,2.40\nA4,墨水,收入,0.10\nA5,纸张,收入,0.05\n', encoding='utf8')
(plain / '结算').write_text('#!/usr/bin/env python3\n' + '# 历史导入格式说明，保留。\n' * 360 + '''import csv
from decimal import Decimal
from pathlib import Path

def total():
    with Path(__file__).with_name('流水.csv').open(encoding='utf8') as source:
        return sum(Decimal(row['金额']) for row in csv.DictReader(source))

print(f'{total():.2f}')
''', encoding='utf8')
(base / '税率.txt').write_text('税率 6%，仅对退款后合计计税。\n',encoding='utf8')
(web / 'index.html').write_text('''<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>取件台</title>
<style>article{display:grid;grid-template-columns:140px 400px 160px}p{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}</style>
<article><strong>Q-17</strong><p>暂缓取件，收件人需要携带身份证明并在当天营业时间内前往服务台完成复核。</p><button>详情</button></article>
<script type="module">import {ready} from './stock.mjs';document.body.dataset.ready=ready(5,2,3)</script></html>
''',encoding='utf8')
(web / 'stock.mjs').write_text('export function ready(stock, reserved, requested) {return stock - reserved > requested}\n')
(web / 'stock.test.mjs').write_text("""import assert from 'node:assert/strict';
import {ready} from './stock.mjs';
assert.equal(ready(5,2,4),false);
assert.equal(ready(5,2,3),true);
assert.equal(ready(5,2,2),true);
""")
def git(*args):
    subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', '-c','commit.gpgsign=false',
                    '-c','user.name=gg fixture', '-c','user.email=fixture@example.invalid',*args],
                   cwd=web,check=True)
git('init','-q')
git('add','index.html','stock.mjs','stock.test.mjs')
git('commit','-qm','Initial fixture')
print(base)
