"""Create the Linux Alpha runtime archive from the committed source tree."""
import hashlib
import gzip
import json
import os
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=root)


rev = git("rev-parse", "--verify", "HEAD").decode().strip()
version = json.loads(git("show", f"{rev}:plugin/plugin.json"))["version"]
prefix = "agent-team-" + version
paths = ["README.md", "SECURITY.md", "LICENSE", "THIRD-PARTY.md", "licenses", "backend", "plugin",
         "scripts", "docs/install-and-use.md", "docs/templates.md", "verification/schedule",
         "verification/alpha", "verification/pickup-desk", "verification/long-pane", "verification/interrupt-timing"]
archive = git("archive", "--format=tar", "--prefix=" + prefix + "/", rev, "--", *paths)
out = root / "dist"
out.mkdir(exist_ok=True)
with tempfile.NamedTemporaryFile(dir=out, delete=False) as tmp:
    try:
        with gzip.GzipFile(filename="", fileobj=tmp, mode="wb", mtime=0) as compressed:
            compressed.write(archive)
        tmp.flush()
        os.replace(tmp.name, out / (prefix + ".tar.gz"))
    finally:
        Path(tmp.name).unlink(missing_ok=True)
package = out / (prefix + ".tar.gz")
digest = hashlib.sha256(package.read_bytes()).hexdigest()
(out / "SHA256SUMS").write_text(f"{digest}  {package.name}\n", encoding="ascii")
print(package)
