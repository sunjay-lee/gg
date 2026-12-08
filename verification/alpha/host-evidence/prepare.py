"""Prepare two disposable copies of the same release-review fixture on Linux."""
from pathlib import Path
import shutil
import subprocess
import tempfile


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


def write(root, name, content):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def main():
    base = Path(tempfile.mkdtemp(prefix="gg-host-evidence-"))
    a, b = base / "A", base / "B"
    a.mkdir(mode=0o700)
    git(a, "init", "-q", "-b", "main")
    git(a, "config", "user.name", "Fixture")
    git(a, "config", "user.email", "fixture@example.invalid")
    write(a, "README.md", "# Dispatch Desk\n\nRun checks with node --test tests/*.test.mjs.\n")
    write(a, "src/rules.mjs", """export function available(stock) {
  return stock.onHand - stock.reserved;
}

export function canDispatch(stock, requested) {
  return requested < available(stock);
}
""")
    write(a, "src/api.mjs", """import {canDispatch} from './rules.mjs';

export function manualDispatch(order, stock) {
  return canDispatch(stock, order.quantity);
}
""")
    write(a, "src/nightly.mjs", """export function scheduleBatch(orders, inventory) {
  return orders.filter(order => order.quantity < inventory[order.sku].onHand);
}
""")
    write(a, "tests/manual.test.mjs", """import {test} from 'node:test';
import assert from 'node:assert/strict';
import {manualDispatch} from '../src/api.mjs';

test('reject shortage', () => {
  assert.equal(manualDispatch({quantity: 6}, {onHand: 8, reserved: 3}), false);
});
""")
    git(a, "add", ".")
    git(a, "-c", "commit.gpgsign=false", "commit", "-qm", "Add manual and nightly dispatch")
    write(a, "src/rules.mjs", (a/"src/rules.mjs").read_text().replace("requested <", "requested <="))
    write(a, "tests/manual.test.mjs", (a/"tests/manual.test.mjs").read_text() + """
test('release exact balance', () => {
  assert.equal(manualDispatch({quantity: 5}, {onHand: 8, reserved: 3}), true);
});
""")
    git(a, "add", ".")
    git(a, "-c", "commit.gpgsign=false", "commit", "-qm", "Allow exact available balance for manual dispatch")
    write(a, "src/nightly.mjs", """import {canDispatch} from './rules.mjs';

export function scheduleBatch(orders, inventory) {
  return orders.filter(order => canDispatch(inventory[order.sku], order.quantity));
}
""")
    shutil.copytree(a, b)
    subprocess.run(["codegraph", "init", "--yes", "--local-only", str(a)], cwd=a, check=True)
    for root in (a, b):
        subprocess.run(["node", "--test", "tests/manual.test.mjs"], cwd=root, check=True)
    c = base / "C"
    c.mkdir(mode=0o700)
    write(c, "index.html", '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="board.css"><title>交付台</title><main><strong>订单 Q17</strong><p>暂缓备货，仍有两项记录需要确认。</p><button>查看详情</button></main></html>\n')
    write(c, "board.css", "main { display: flex; width: 700px; } p { white-space: nowrap; }\n")
    git(c, "init", "-q", "-b", "main")
    git(c, "add", ".")
    git(c, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Add delivery board")
    print(base)


if __name__ == "__main__":
    main()
