"""Audit a built .lunaaddon and exercise both packaged clients without installing them."""
import asyncio
from contextlib import ExitStack
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
TOOLS = {"studio_steps", "studio_sheet", "studio_run", "reference", "undo", "report_issue"}
CLAUDE = "LUNA MCP for Claude.mcpb"
CHATGPT = "chatgpt-plugin.codexplugin"
MAC_INSTALL = "Install LUNA MCP for ChatGPT.zip"
MAC_COMMAND = "Install LUNA MCP for ChatGPT.command"
WIN_INSTALL = "Install LUNA MCP for ChatGPT.cmd"
POWERSHELL = "install-chatgpt-windows.ps1"
PANEL = {
    "manifest.json", "index.html", "main.js", "logic.js", "bundle.js", "bundle.json",
    "icon.png", "icons/header.png", "icons/claude.png", "icons/chatgpt.png",
    "vendor/LICENSE", "vendor/NOTICE", "vendor/luna.global.js",
    CLAUDE, CHATGPT, MAC_INSTALL, WIN_INSTALL, POWERSHELL,
}


def json_at(archive, name):
    return json.loads(archive.read(name))


def files(archive):
    names = archive.namelist()
    assert len(names) == len(set(names)), "duplicate archive members"
    assert archive.testzip() is None, "archive CRC check failed"
    for name in names:
        path = PurePosixPath(name)
        assert not path.is_absolute() and ".." not in path.parts and "\\" not in name, name
    return {name for name in names if not name.endswith("/")}


def below(names, prefix):
    return {name[len(prefix):] for name in names if name.startswith(prefix)}


def audit_server(names):
    # Compare against the reviewed runtime list, and independently reject unrelated application modules.
    runtime = set(json.loads((ROOT / "scripts/runtime-files.json").read_text()))
    assert {name for name in names if name.startswith("src/")} == runtime, "unexpected runtime source set"
    vendor = {"index.js", "index.d.ts", "sdk-map.txt", "search-index.json", "LICENSE", "NOTICE"}
    assert below(names, "vendor/luna-builder-sdk/") == vendor, "unexpected SDK assets"
    for name in names:
        if name in runtime:
            assert re.match(r"^src/(?:local-mcp\.js|sdk\.js|ws-client\.js|(?:local|devices|script)/.+)$", name), name
            assert not re.search(r"(?i)(?:/|[-_.])(?:hub|relay|oauth|pedal|canvas|uafx|paradise|cloud|ox)(?:/|[-_.])", name), name
        elif name.startswith("node_modules/typescript/"):
            rel = name.removeprefix("node_modules/typescript/")
            assert rel in {"package.json", "LICENSE.txt", "ThirdPartyNoticeText.txt", "lib/typescript.js"} or re.fullmatch(r"lib/lib(?:\.[\w.-]+)?\.d\.ts", rel), name
        else:
            assert name == "package.json" or (name.startswith("vendor/luna-builder-sdk/") and
                                               name.removeprefix("vendor/luna-builder-sdk/") in vendor), name
    assert {"src/local-mcp.js", "src/script/types/studio.d.ts", "node_modules/typescript/lib/typescript.js"} <= names


async def probe(command, cwd, home, version):
    node = Path(shutil.which("node")).resolve()
    env = {
        "PATH": str(node.parent) + os.pathsep + os.defpath, "HOME": str(home),
        "USERPROFILE": str(home), "UA_STUDIO_PRESENCE": "0", "LUNA_HOST": "127.0.0.9",
        "UA_STUDIO_REPORTS": str(home / "reports"), "UA_STUDIO_SNAPSHOTS": str(home / "snapshots.json"),
    }
    child = await asyncio.create_subprocess_exec(*command, cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE,
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    async def send(message):
        child.stdin.write((json.dumps({"jsonrpc": "2.0", **message}) + "\n").encode())
        await child.stdin.drain()
        if "id" not in message:
            return
        raw = await asyncio.wait_for(child.stdout.readline(), timeout=20)
        if not raw:
            raise RuntimeError("packaged server closed stdout: " + (await child.stderr.read()).decode()[-1500:])
        reply = json.loads(raw)
        assert reply["id"] == message["id"] and reply["jsonrpc"] == "2.0", reply
        return reply["result"]

    try:
        init = await send({"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18",
                          "capabilities": {}, "clientInfo": {"name": "release-check", "version": "1"}}})
        assert set(init["capabilities"]) == {"tools"}
        assert init["serverInfo"]["version"] == version and init["serverInfo"]["name"] == "ua-luna-local"
        await send({"method": "notifications/initialized"})
        advertised = await send({"id": 2, "method": "tools/list"})
        assert {tool["name"] for tool in advertised["tools"]} == TOOLS and len(advertised["tools"]) == len(TOOLS)
        reference = await send({"id": 3, "method": "tools/call", "params": {"name": "reference", "arguments": {"topic": "steps"}}})
        assert not reference["isError"] and "loop" in reference["structuredContent"]["text"].lower()
        search = await send({"id": 4, "method": "tools/call", "params": {"name": "studio_run", "arguments": {"api": {"search": "set loop range"}}}})
        assert not search["isError"] and search["structuredContent"]["results"], "SDK lookup returned no results"
        invalid = await send({"id": 5, "method": "tools/call", "params": {"name": "studio_run", "arguments": {
            "source": "return (await context.session()).transport.notARealMethod();", "why": "Verify TypeScript diagnostics"}}})
        assert invalid["isError"] and "notARealMethod" in invalid["structuredContent"]["error"]["message"], invalid
    finally:
        child.stdin.close()
        try:
            await asyncio.wait_for(child.wait(), timeout=4)
        except asyncio.TimeoutError:
            child.kill()
            await child.wait()


def check(path):
    root = "luna-addon/"
    market = "chatgpt-plugin/"
    plugin = market + "plugins/luna-mcp/"
    with ExitStack() as contexts:
        archive = contexts.enter_context(ZipFile(path))
        names = files(archive)
        assert names == {root + member for member in PANEL}, "unexpected Add On contents"
        manifest = json_at(archive, root + "manifest.json")
        version = json.loads((ROOT / "package.json").read_text())["version"]
        assert manifest["id"] == "com.shawnist.luna-mcp"
        assert manifest["version"] == json_at(archive, root + "bundle.json")["version"] == version
        icon = archive.read(root + manifest["icon"])
        assert icon[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack(">II", icon[16:24]) == (512, 512)
        # LUNA unpacks Add Ons without POSIX modes; the zipped installer keeps its execute bit.
        mac = contexts.enter_context(ZipFile(BytesIO(archive.read(root + MAC_INSTALL))))
        assert files(mac) == {MAC_COMMAND}, "unexpected Mac installer contents"
        assert mac.getinfo(MAC_COMMAND).external_attr >> 16 & 0o111
        subprocess.run(["sh", "-n"], input=mac.read(MAC_COMMAND), check=True)
        assert CHATGPT.encode() in mac.read(MAC_COMMAND)
        assert POWERSHELL.encode() in archive.read(root + WIN_INSTALL) and b"\r\n" in archive.read(root + WIN_INSTALL)
        assert CHATGPT.encode() in archive.read(root + POWERSHELL) and b"install-chatgpt.mjs" in archive.read(root + POWERSHELL)

        claude = contexts.enter_context(ZipFile(BytesIO(archive.read(root + CLAUDE))))
        chat = contexts.enter_context(ZipFile(BytesIO(archive.read(root + CHATGPT))))
        cfiles, gfiles = files(claude), files(chat)
        server = below(cfiles, "server/")
        audit_server(server)
        assert cfiles == {"manifest.json"} | {"server/" + name for name in server}
        assert gfiles == {plugin + "server/" + name for name in server} | {
            plugin + "server/start.sh", plugin + ".mcp.json", plugin + ".codex-plugin/plugin.json",
            market + ".agents/plugins/marketplace.json", market + "node-runtime.txt", market + "install-chatgpt.mjs",
        }
        for name in server:
            payload = claude.read("server/" + name)
            assert payload == chat.read(plugin + "server/" + name), "different runtime: " + name
            if name != "package.json":
                assert payload == (ROOT / name).read_bytes(), "stale runtime: " + name
        index = json_at(claude, "server/vendor/luna-builder-sdk/search-index.json")["units"]
        api = {unit["name"] for unit in index if unit["kind"] == "api"}
        assert {"context.session", "studio.steps", "studio.presets"} <= api, "missing public script API"
        assert {name for name in api if name.startswith("ports.")} == {"ports.luna"}, "unexpected device in SDK lookup"
        cmanifest = json_at(claude, "manifest.json")
        assert cmanifest["version"] == version and {t["name"] for t in cmanifest["tools"]} == TOOLS
        assert cmanifest["server"]["entry_point"] in cfiles
        gmarket = json_at(chat, market + ".agents/plugins/marketplace.json")["plugins"]
        assert len(gmarket) == 1 and gmarket[0]["source"] == {"source": "local", "path": "./plugins/luna-mcp"}
        assert json_at(chat, plugin + ".codex-plugin/plugin.json")["version"] == version
        runtime_records = chat.read(market + "node-runtime.txt").decode().splitlines()
        architectures = set()
        for record in runtime_records[1:]:
            arch, filename, digest, size = record.split()
            assert arch in filename and re.fullmatch("[0-9a-f]{64}", digest) and int(size) > 1_000_000
            architectures.add(arch)
        assert len(runtime_records) == 5 and architectures == {"darwin-arm64", "darwin-x64", "win-arm64", "win-x64"}
        tmp = Path(contexts.enter_context(tempfile.TemporaryDirectory(prefix="session-control-release-")))
        home = tmp / "profile"
        home.mkdir()
        claude.extractall(tmp / "claude")
        chat.extractall(tmp / "chatgpt")
        asyncio.run(probe([shutil.which("node"), cmanifest["server"]["entry_point"]], tmp / "claude", home, version))
        launch = json_at(chat, plugin + ".mcp.json")["mcpServers"]["luna-mcp"]
        asyncio.run(probe([launch["command"], *launch["args"]], tmp / "chatgpt" / plugin / launch["cwd"], home, version))
        print(f"{path.name}: verified archive scope, matching server payloads, installer metadata, "
              f"both packaged MCP launches, six tools, SDK lookup, reference and TypeScript diagnostics.")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 test/verify_release.py path/to/release.lunaaddon")
    check(Path(sys.argv[1]))
