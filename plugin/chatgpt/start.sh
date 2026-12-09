#!/bin/sh
# Launch LUNA MCP for ChatGPT with Node 22.4 or later. First the Node.js the installer downloaded
# (~/Library/Application Support/LUNA MCP/runtime/current), then, for developers, the usual places:
# PATH, Homebrew, nvm, Volta, /usr/local. An app launched from the Dock may not have the shell's PATH.
# Nothing may be printed to stdout: it carries the MCP protocol. The chosen Node goes to stderr.
here="$(cd "$(dirname "$0")" && pwd)"
for n in "$HOME/Library/Application Support/LUNA MCP/runtime/current/bin/node" "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node $(ls -d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -rV) "$HOME/.volta/bin/node" /usr/local/bin/node; do
  [ -n "$n" ] && [ -x "$n" ] || continue
  ok=$("$n" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.stdout.write(a>22||(a===22&&b>=4)?"y":"n")' 2>/dev/null)
  if [ "$ok" = "y" ]; then
    echo "LUNA MCP: using $n" >&2
    exec "$n" "$here/src/local-mcp.js" "$@"
  fi
done
echo "LUNA MCP needs Node.js 22.4 or later; none was found. Run the LUNA MCP installer for ChatGPT again." >&2
exit 1
