"""Opt-in: one read-only Agent Team job in a disposable repo, using real Codex quota.

CODEX_BIN=/abs/path/to/codex python3 scripts/smoke-live.py
"""
import json
import os
import queue
import subprocess
import tempfile
import threading
import time
from pathlib import Path


def smoke(base):
    plugin = Path(__file__).resolve().parents[1] / "plugin"
    config, = json.loads((plugin / "mcp_config.json").read_text())["mcpServers"].values()
    root = base / "repo"
    root.mkdir()
    subprocess.run(["git", "init", "-q", root], check=True)
    (root / "README.md").write_text("The sample project is called Juniper.\n")
    args = [arg.replace("${PLUGIN_ROOT}", str(plugin)) for arg in config["args"]]
    env = dict(os.environ, PLUGIN_ROOT=str(plugin), AGENT_TEAM_PROJECT_ROOT=str(root),
               AGENT_TEAM_STATE_DIR=str(base / "state"))
    p = subprocess.Popen(["node", *args], env=env, cwd=root, stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE, text=True, bufsize=1)
    replies = queue.Queue()

    def read():
        for line in p.stdout:
            replies.put(json.loads(line))
        replies.put(None)

    threading.Thread(target=read, daemon=True).start()
    seq = 0

    def send(message):
        p.stdin.write(json.dumps(dict(message, jsonrpc="2.0")) + "\n")
        p.stdin.flush()

    def request(method, params):
        nonlocal seq
        seq += 1
        send(dict(id=seq, method=method, params=params))
        while True:
            reply = replies.get(timeout=35)
            if reply is None:
                raise RuntimeError("MCP server exited")
            if reply.get("id") == seq:
                if "error" in reply:
                    raise RuntimeError(reply["error"])
                result = reply["result"]
                if result.get("isError"):
                    raise RuntimeError(result.get("content"))
                return result

    def tool(name, args):
        return request("tools/call", dict(name=name, arguments=args))

    try:
        request("initialize", dict(protocolVersion="2025-06-18", capabilities={},
                                   clientInfo=dict(name="team-smoke", version="1")))
        send(dict(method="notifications/initialized"))
        tools = request("tools/list", {})["tools"]
        entry = next(t for t in tools if t["name"] == "team_open")
        uri = entry["_meta"]["ui"]["resourceUri"]
        html = request("resources/read", {"uri": uri})["contents"][0]["text"]
        assert "<html" in html.lower()
        print("MCP registered panel resource", uri, flush=True)
        result = tool("team_run", dict(role="explorer", auto_route=False,
                      goal="Read README.md and return the project name only."))
        data = result.get("structuredContent") or json.loads(result["content"][0]["text"])
        job = data.get("job_id") or data["id"]
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            result = tool("team_status", dict(job_id=job))
            state = result["structuredContent"]
            if state["status"] == "completed":
                assert "juniper" in str(state["messages"]).lower(), "No matching project name"
                print("Live Explorer completed with correct file-derived answer")
                return
            if state["status"] in ("failed", "cancelled", "interrupted"):
                raise RuntimeError(str(state.get("messages", []))[-900:])
            time.sleep(1)
        raise TimeoutError("No terminal state in 120 seconds")
    finally:
        p.stdin.close()
        try:
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            p.terminate()
            p.wait(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="agent-team-live-") as tmp:
        smoke(Path(tmp))
