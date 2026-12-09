// The last step of installing LUNA MCP in ChatGPT, run with the Node.js the installer just downloaded.
// The Windows installer (install-chatgpt-windows.ps1) calls it; it is plain Node so it can be tested on
// any machine.
//
//   node install-chatgpt.mjs --plugin=<marketplace folder> --node=<node executable> [--codex=<codex>]
//
// 1. Points the plugin's .mcp.json straight at that Node (no shell launcher, so it works on Windows).
// 2. Backs up ChatGPT's Codex settings (CODEX_HOME or ~/.codex, config.toml).
// 3. Removes earlier installs (the pre-rename "ua-studio", or a luna-mcp marketplace pointing elsewhere),
//    then registers the folder as the "luna-mcp" marketplace and installs luna-mcp@luna-mcp, with the
//    Codex that ships inside ChatGPT (passed in), else `codex` on PATH.
// Prints ASCII only: a Windows console may not show other characters. Exit 0 on success.

import { constants, copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? '';
const say = (line = '') => process.stdout.write(`${line}\n`);
const fail = (why) => { say(); say(`Not installed: ${why}`); process.exit(1); };

const plugin = arg('plugin');
const node = arg('node');
if (!plugin || !existsSync(path.join(plugin, '.agents', 'plugins', 'marketplace.json'))) fail(`no plugin folder at ${plugin || '(none given)'}.`);
if (!node || !existsSync(node)) fail(`no Node.js at ${node || '(none given)'}.`);

// 1. Launch config: Node runs the server directly; args and cwd are relative to the plugin root.
const mcp = path.join(plugin, 'plugins', 'luna-mcp', '.mcp.json');
writeFileSync(mcp, `${JSON.stringify({ mcpServers: { 'luna-mcp': { command: node, args: ['server/src/local-mcp.js'], cwd: '.' } } }, null, 2)}\n`);

// 2. Settings backup.
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const config = path.join(codexHome, 'config.toml');
if (existsSync(config)) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  copyFileSync(config, `${config}.bak-luna-mcp-${stamp}-${randomUUID()}`, constants.COPYFILE_EXCL);
  say('[ok] Settings backed up');
}

// 3. Registration with ChatGPT's Codex.
function onPath(names) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) for (const n of names) { const p = path.join(d, n); if (existsSync(p)) return p; }
  return '';
}
const windows = process.platform === 'win32';
const codex = arg('codex') && existsSync(arg('codex')) ? arg('codex') : onPath(windows ? ['codex.exe', 'codex.cmd'] : ['codex']);
if (!codex) fail('ChatGPT\'s plugin manager (Codex) was not found. Install or update the ChatGPT desktop app, open it once, then run this again.');
// A .cmd shim (npm) needs a shell on Windows; quote every argument for it.
const shell = windows && /\.cmd$/i.test(codex);
const q = (s) => (shell ? `"${s}"` : s);
const run = (...args) => spawnSync(shell ? q(codex) : codex, args.map(q), { stdio: ['ignore', 'pipe', 'pipe'], shell, encoding: 'utf8' });

run('plugin', 'remove', 'ua-studio@ua-studio-local');
run('plugin', 'marketplace', 'remove', 'ua-studio-local');
run('plugin', 'marketplace', 'remove', 'luna-mcp');
const added = run('plugin', 'marketplace', 'add', plugin);
if (added.status !== 0) fail(`ChatGPT's plugin manager refused the plugin folder. ${(added.stderr || added.stdout || '').trim().slice(0, 300)}`);
const installed = run('plugin', 'add', 'luna-mcp@luna-mcp');
if (installed.status !== 0) fail((installed.stderr || installed.stdout || 'ChatGPT\'s plugin manager could not install LUNA MCP.').trim().slice(0, 300));
say('[ok] Installed in ChatGPT');
say();
say('Done. Quit and reopen ChatGPT, then ask:');
say('"Is anything soloed or muted in my LUNA session?"');
