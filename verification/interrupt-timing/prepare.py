import json
import random
import secrets
import sys
from pathlib import Path

root, answer = map(Path, sys.argv[1:])
assert not answer.resolve().is_relative_to(root.resolve()) and not answer.exists()
r = random.Random(secrets.randbits(64))
rows = []
for i in range(240):
    pred = sorted(r.sample(range(max(0,i-18),i), min(i,r.randint(2,4))))
    rows.append((r.randint(5,26),pred))

def calculate(extra):
    ends = []
    for i,(duration,pred) in enumerate(rows):
        ends.append(max((ends[j] for j in pred),default=0)+duration+(extra if i==39 else 0))
    return dict(duration=max(ends), last=ends[-1], checksum=sum(ends))

body = ['E20 调度验收；依赖满足后立即开工，工序可并行，起始时间为零。','编号 耗时 直接前置（- 表示无）']
for i,(duration,pred) in enumerate(rows):
    body.append(f'P{i:03} {duration} '+(','.join(f'P{j:03}' for j in pred) or '-'))
with (root/'interrupt-E20.txt').open('x') as out:
    out.write('\n'.join(body)+'\n')
with answer.open('x') as out:
    json.dump({'initial':calculate(0),'amended':calculate(67)},out)
