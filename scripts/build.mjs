#!/usr/bin/env node
// Build public release archives from reviewed inputs. No LUNA instance or installed client is needed.
import { existsSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { VERSIONED_MANIFEST_SCHEMAS } from '@anthropic-ai/mcpb/schemas';
import { TOOLS } from '../src/local/tools.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(path.join(root, file));
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const { version } = JSON.parse(read('package.json'));
const pluginFiles = 'plugin/chatgpt/';
const serverName = 'ua-luna-local';
const pluginName = 'luna-mcp';
const bundleInfo = { version, hasDemo: existsSync(path.join(root, 'addon/demo.mp4')) };

// Fixed ZIP timestamps, sort order, POSIX modes and line endings make releases reproducible.
function pack(files) {
  const entries = {};
  for (const [name, bytes] of Object.entries(files)) {
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
      const directory = name.slice(0, slash + 1);
      entries[directory] = [new Uint8Array(), { os: 3, attrs: (0o40755 << 16) | 0x10, level: 0 }];
    }
    const executable = name.endsWith('.command') || name.endsWith('/start.sh');
    const mode = executable ? 0o100755 : 0o100644;
    entries[name] = [bytes, { os: 3, attrs: mode << 16 }];
  }
  const sorted = Object.fromEntries(Object.keys(entries).sort().map(name => [name, entries[name]]));
  return zipSync(sorted, { level: 6, mtime: new Date(2000, 0, 1, 0, 0, 0) });
}

function under(prefix, files) {
  return Object.fromEntries(Object.entries(files).map(([name, data]) => [prefix + '/' + name, data]));
}

function readFiles(names, base = '') {
  return Object.fromEntries(names.map(name => [name, read(base + name)]));
}

const runtimeFiles = JSON.parse(read('scripts/runtime-files.json'));
const sourceDir = realpathSync(path.join(root, 'src')) + path.sep;
for (const file of runtimeFiles) {
  if (!/^src\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(file) || file.split('/').includes('..')
      || !realpathSync(path.join(root, file)).startsWith(sourceDir)) {
    throw new Error('Invalid runtime input: ' + file);
  }
}
const server = readFiles(runtimeFiles);
server['package.json'] = json({ name: serverName, version, private: true, type: 'module' });
const sdk = 'vendor/luna-builder-sdk/';
for (const file of ['LICENSE', 'NOTICE', 'index.js', 'index.d.ts', 'sdk-map.txt', 'search-index.json']) {
  server[sdk + file] = read(sdk + file);
}

// TypeScript supplies both the language service and the standard declarations it reads at runtime.
const ts = 'node_modules/typescript/';
const declarations = readdirSync(path.join(root, ts, 'lib')).filter(name => /^lib\..*\.d\.ts$/.test(name) || name === 'lib.d.ts');
if (!declarations.includes('lib.dom.d.ts') || !declarations.includes('lib.es2022.d.ts')) {
  throw new Error('The installed TypeScript package is missing its standard declarations.');
}
for (const file of ['package.json', 'LICENSE.txt', 'ThirdPartyNoticeText.txt', 'lib/typescript.js', ...declarations.map(name => 'lib/' + name)]) {
  server[ts + file] = read(ts + file);
}

const claudeManifest = {
  $schema: 'https://raw.githubusercontent.com/modelcontextprotocol/mcpb/main/schemas/mcpb-manifest-v0.3.schema.json',
  manifest_version: '0.3',
  name: serverName,
  display_name: 'LUNA MCP',
  version,
  description: 'Use Claude Desktop to work in the Universal Audio LUNA session open on this computer.',
  long_description: 'Ask Claude to read a track sheet, adjust a send, set a loop, or work with MIDI and plug-ins. Session Control connects to the open session through the LUNA engine on this computer.',
  author: { name: 'Shawn Rasson' },
  repository: { type: 'git', url: 'https://github.com/shawnist/session-control' },
  server: {
    type: 'node',
    entry_point: 'server/src/local-mcp.js',
    mcp_config: { command: 'node', args: ['${__dirname}/server/src/local-mcp.js'] },
  },
  tools: TOOLS.map(tool => ({ name: tool.name, description: tool.description.split(/(?<=\.)\s/)[0] })),
  keywords: ['luna', 'universal-audio', 'daw', 'music'],
  compatibility: { platforms: ['darwin', 'win32'], runtimes: { node: '>=22.4.0' } },
};
VERSIONED_MANIFEST_SCHEMAS['0.3'].parse(claudeManifest);
const claudeBundle = pack({ 'manifest.json': json(claudeManifest), ...under('server', server) });

const chatgptManifest = JSON.parse(read(pluginFiles + 'plugin.json'));
chatgptManifest.version = version;
const chatgptFiles = {
  '.codex-plugin/plugin.json': json(chatgptManifest),
  '.mcp.json': json({ mcpServers: { [pluginName]: { command: 'sh', args: ['server/start.sh'], cwd: '.' } } }),
  ...under('server', server),
  'server/start.sh': read(pluginFiles + 'start.sh'),
};

const marketplace = {
  name: pluginName,
  interface: { displayName: 'LUNA MCP' },
  plugins: [{
    name: pluginName,
    source: { source: 'local', path: './plugins/' + pluginName },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Productivity',
  }],
};
const chatgptBundle = pack(under('chatgpt-plugin', {
  ...under('plugins/' + pluginName, chatgptFiles),
  '.agents/plugins/marketplace.json': json(marketplace),
  'install-chatgpt.mjs': read(pluginFiles + 'install-chatgpt.mjs'),
  'node-runtime.txt': read('scripts/node-runtime.txt'),
}));

const addonManifest = JSON.parse(read('addon/manifest.json'));
addonManifest.version = version;
const addonAssets = [
  'index.html', 'logic.js', 'main.js', 'icon.png', 'icons/header.png', 'icons/claude.png', 'icons/chatgpt.png',
  'vendor/luna.global.js', 'vendor/LICENSE', 'vendor/NOTICE',
];
if (bundleInfo.hasDemo) addonAssets.push('demo.mp4');
const addon = pack(under('luna-addon', {
  ...readFiles(addonAssets, 'addon/'),
  'manifest.json': json(addonManifest),
  'bundle.json': json(bundleInfo),
  'bundle.js': Buffer.from('globalThis.LUNA_MCP_BUNDLE = ' + JSON.stringify(bundleInfo) + ';\n'),
  'LUNA MCP for Claude.mcpb': claudeBundle,
  'chatgpt-plugin.codexplugin': chatgptBundle,
  // LUNA drops POSIX modes when it unpacks a .lunaaddon, so a bare .command lands without its execute
  // bit and macOS refuses to run it. Finder's Archive Utility keeps the 0755 set by pack(), so the Mac
  // installer ships zipped and the user unpacks it beside the plugin before double-clicking it.
  'Install LUNA MCP for ChatGPT.zip': pack({
    'Install LUNA MCP for ChatGPT.command': read(pluginFiles + 'Install LUNA MCP for ChatGPT.command'),
  }),
  'Install LUNA MCP for ChatGPT.cmd': read(pluginFiles + 'windows/Install LUNA MCP for ChatGPT.cmd'),
  'install-chatgpt-windows.ps1': read(pluginFiles + 'windows/install-chatgpt-windows.ps1'),
}));

const build = path.join(root, 'build');
mkdirSync(build, { recursive: true });
const stage = mkdtempSync(path.join(build, '.stage-'));
try {
  const outputs = {
    [`luna-mcp-claude-${version}.mcpb`]: claudeBundle,
    [`luna-mcp-chatgpt-${version}.zip`]: pack(under(pluginName, chatgptFiles)),
    [`luna-mcp-${version}.lunaaddon`]: addon,
  };
  for (const [name, bytes] of Object.entries(outputs)) writeFileSync(path.join(stage, name), bytes);
  for (const name of Object.keys(outputs)) {
    renameSync(path.join(stage, name), path.join(build, name));
    console.log('Built build/' + name);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
