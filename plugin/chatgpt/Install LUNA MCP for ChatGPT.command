#!/bin/sh
# Install LUNA MCP in ChatGPT on a Mac (beta), from the copy this Add On carries.
#
# 1. Unpacks the plugin marketplace next to this file (chatgpt-plugin.codexplugin) to
#    ~/Library/Application Support/LUNA MCP/chatgpt-plugin, so a LUNA Add On update can't move it.
# 2. Downloads the official Node.js release named in its node-runtime.txt from nodejs.org, unmodified,
#    checks it against the SHA-256 recorded at build time, and keeps it in
#    ~/Library/Application Support/LUNA MCP/runtime (skipped when that version is already there).
#    The plugin's launcher (server/start.sh) uses it. Nothing goes into system folders.
# 3. Backs up ~/.codex/config.toml, then registers the plugin folder as the "luna-mcp" marketplace and
#    installs luna-mcp from it (removing the earlier "ua-studio" install), with the Codex that ships
#    inside ChatGPT (or `codex` on PATH).
# It stops before changing ChatGPT's settings if anything before step 3 fails.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
zip="$here/chatgpt-plugin.codexplugin"
support="$HOME/Library/Application Support/LUNA MCP"
dest="$support/chatgpt-plugin"
say() { printf '%s\n' "$*"; }
fail() { say ""; say "Not installed: $*"; say ""; say "Press Return to close."; read -r _; exit 1; }

say "LUNA MCP → ChatGPT (beta)"
say ""
[ -f "$zip" ] || fail "the plugin isn't next to this installer ($zip)."

codex=""
for c in "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" "$(command -v codex 2>/dev/null)" /opt/homebrew/bin/codex /usr/local/bin/codex; do
  [ -n "$c" ] && [ -x "$c" ] && { codex="$c"; break; }
done
[ -n "$codex" ] || fail "ChatGPT for Mac wasn't found in Applications. Install it from https://chatgpt.com/download and run this again."

# 1. The plugin.
mkdir -p "$support" || fail "couldn't create $support."
tmp="$dest.new"
rm -rf "$tmp" && mkdir -p "$tmp" && ditto -x -k "$zip" "$tmp" && [ -f "$tmp/chatgpt-plugin/.agents/plugins/marketplace.json" ] \
  && rm -rf "$dest" && mv "$tmp/chatgpt-plugin" "$dest" && rmdir "$tmp" || fail "couldn't unpack the plugin to $dest."
say "✓ Plugin copied"

# 2. Node.js, the official release, for this Mac's chip (Apple silicon even under Rosetta).
spec="$dest/node-runtime.txt"
[ -f "$spec" ] || fail "the plugin has no node-runtime.txt."
version=$(awk '$1 == "version" { print $2 }' "$spec")
arch=x64; [ "$(sysctl -in hw.optional.arm64 2>/dev/null)" = "1" ] && arch=arm64
line=$(awk -v a="darwin-$arch" '$1 == a' "$spec")
file=$(printf '%s' "$line" | awk '{ print $2 }'); sha=$(printf '%s' "$line" | awk '{ print $3 }'); bytes=$(printf '%s' "$line" | awk '{ print $4 }')
[ -n "$version" ] && [ -n "$file" ] && [ -n "$sha" ] || fail "node-runtime.txt names no Node.js for this Mac ($arch)."
runtime="$support/runtime/node-$version-darwin-$arch"
if [ -x "$runtime/bin/node" ] && [ "$("$runtime/bin/node" --version 2>/dev/null)" = "$version" ]; then
  say "✓ Node.js $version already downloaded"
else
  mb=$(( (${bytes:-0} + 524288) / 1048576 ))
  printf '%s' "… Downloading Node.js $version from nodejs.org (about $mb MB)"
  dl=$(mktemp -d "${TMPDIR:-/tmp}/luna-mcp-node.XXXXXX") || fail "couldn't make a temporary folder."
  if ! curl -fsSL --retry 2 -o "$dl/$file" "https://nodejs.org/dist/$version/$file"; then
    say ""; rm -rf "$dl"; fail "couldn't download Node.js. Check your internet connection and run this again."
  fi
  got=$(shasum -a 256 "$dl/$file" | awk '{ print $1 }')
  if [ "$got" != "$sha" ]; then
    say ""; rm -rf "$dl"; fail "the Node.js download didn't match its published checksum. Nothing was installed."
  fi
  tar -xzf "$dl/$file" -C "$dl" || { say ""; rm -rf "$dl"; fail "couldn't unpack Node.js."; }
  mkdir -p "$support/runtime" && rm -rf "$runtime" && mv "$dl/${file%.tar.gz}" "$runtime" || { say ""; rm -rf "$dl"; fail "couldn't keep Node.js in $support/runtime."; }
  rm -rf "$dl"
  [ "$("$runtime/bin/node" --version 2>/dev/null)" = "$version" ] || { say ""; fail "the downloaded Node.js doesn't run on this Mac."; }
  printf '\r%s\n' "✓ Downloaded Node.js $version from nodejs.org, checked                    "
fi
ln -sfn "$runtime" "$support/runtime/current" || fail "couldn't point LUNA MCP at Node.js."
# Older Node.js copies this installer downloaded.
for old in "$support"/runtime/node-v*; do [ "$old" = "$runtime" ] || rm -rf "$old"; done

# 3. ChatGPT's settings.
config="${CODEX_HOME:-$HOME/.codex}/config.toml"
if [ -f "$config" ]; then
  backup=$(mktemp "$config.bak-luna-mcp-$(date +%Y%m%d-%H%M%S).XXXXXX") || fail "couldn't create a settings backup. Check that you can write to the settings folder."
  cp "$config" "$backup" || fail "couldn't copy your settings to $backup."
  say "✓ Settings backed up"
fi
# Remove earlier installs (the pre-rename "ua-studio", or one pointing somewhere else), then add and install.
"$codex" plugin remove ua-studio@ua-studio-local </dev/null >/dev/null 2>&1
"$codex" plugin marketplace remove ua-studio-local </dev/null >/dev/null 2>&1
"$codex" plugin marketplace remove luna-mcp </dev/null >/dev/null 2>&1
"$codex" plugin marketplace add "$dest" </dev/null >/dev/null 2>&1 || fail "ChatGPT's plugin manager refused the plugin folder."
out=$("$codex" plugin add luna-mcp@luna-mcp </dev/null 2>&1) || fail "$out"
say "✓ Installed in ChatGPT"
say ""
say "Done. Quit and reopen ChatGPT, then ask:"
say "\"Is anything soloed or muted in my LUNA session?\""
say ""
say "Press Return to close."
read -r _
