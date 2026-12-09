// The "LUNA MCP" Add On (addon/) and the presence record the local MCP writes for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { presence, PRESENCE_CONTEXT, PRESENCE_RECORD } from '../src/local/presence.js';
import '../addon/logic.js';

const { LunaMcpAddOn } = globalThis;
const now = Date.parse('2026-12-04T12:00:00Z');

test('Add On status distinguishes a closed session from one without recorded use', () => {
  assert.equal(LunaMcpAddOn.status({ hasSession: false, presence: null, bundled: '0.1.234', now }).title, 'Open a session');
  const empty = LunaMcpAddOn.status({ hasSession: true, presence: null, bundled: '0.1.234', now });
  assert.deepEqual([empty.tone, empty.title], ['idle', 'No assistant activity recorded here']);
});

function statusFor(presence) {
  return LunaMcpAddOn.status({ hasSession: true, presence, bundled: '0.1.234', now });
}

test('Add On shows the client and age of recorded use, even days after the client left', () => {
  const recentUse = { version: '0.1.234', seenAt: '2026-12-04T11:58:00Z' };
  const unknown = statusFor(recentUse);
  assert.deepEqual([unknown.tone, unknown.title, unknown.detail], ['idle', 'Last assistant activity', 'LUNA MCP 0.1.234 · 2 min ago']);
  const claude = statusFor({ ...recentUse, client: 'claude-ai' });
  assert.equal(claude.title, 'Last used with Claude');
  const gpt = statusFor({ version: '0.1.234', seenAt: '2026-11-30T12:00:00Z', client: 'codex-mcp-client' });
  assert.deepEqual([gpt.tone, gpt.title, gpt.detail], ['idle', 'Last used with ChatGPT', 'LUNA MCP 0.1.234 · 4 days ago']);
});

test('Add On compares the last recorded version to the bundled version', () => {
  const record = { version: '0.1.229', seenAt: '2026-12-04T09:00:00Z' };
  const gpt = statusFor({ ...record, client: 'codex-mcp-client' });
  assert.deepEqual([gpt.title, gpt.app, gpt.tone, gpt.update], ['Last used with ChatGPT', 'ChatGPT', 'warn', true]);
  assert.equal(gpt.detail, 'LUNA MCP 0.1.229 · 3 h ago. Version 0.1.234 is included in this Add On.');
  const old = statusFor(record);
  assert.deepEqual([old.title, old.app, old.update], ['Last assistant activity', null, true]);
  assert.equal(old.detail, gpt.detail);
  const dev = statusFor({ ...record, version: 'dev' });
  assert.equal(dev.tone, 'idle');
  assert.ok(!dev.update);
  assert.equal(LunaMcpAddOn.compareVersions('0.1.10', '0.1.9'), 1);
});

test('Add On mode: the intro sells until an assistant has been seen here or before', () => {
  assert.equal(LunaMcpAddOn.mode({ presence: null, seenBefore: false }), 'intro');
  assert.equal(LunaMcpAddOn.mode({ presence: null, seenBefore: true }), 'working');
  assert.equal(LunaMcpAddOn.mode({ presence: { version: '0.1.235', seenAt: 'x' }, seenBefore: false }), 'working');
});

test('Add On capabilities: six jobs, each with a description and at least one example request', () => {
  assert.deepEqual(LunaMcpAddOn.CAPABILITIES.map((c) => c.job), ['Ask', 'Mix', 'Plug-ins', 'Arrange', 'MIDI', 'Render']);
  for (const c of LunaMcpAddOn.CAPABILITIES) { assert.ok(c.what); assert.ok(c.examples.length >= 1); }
});

test('Add On manifest and page agree with the build', () => {
  const m = JSON.parse(readFileSync(new URL('../addon/manifest.json', import.meta.url), 'utf8'));
  assert.equal(m.id, PRESENCE_CONTEXT, 'the panel reads the context the server writes');
  assert.equal(m.html, 'index.html');
  assert.ok(LunaMcpAddOn.FALLBACK_DIRS.mac.endsWith(`Add Ons/${m.package_name}`), 'the Mac fallback uses the package_name LUNA unpacks to');
  assert.ok(LunaMcpAddOn.FALLBACK_DIRS.windows.endsWith(`Add Ons\\${m.package_name}`), 'and so does the Windows one');
  const html = readFileSync(new URL('../addon/index.html', import.meta.url), 'utf8');
  for (const src of ['vendor/luna.global.js', 'logic.js', 'bundle.js', 'main.js']) assert.ok(html.includes(`src="${src}"`));
});

function fakeClient(sessionUid = 's1') {
  const writes = [];
  const fields = new Map();
  const store = {
    load: async () => {},
    add: async (r, f, v) => { if (!fields.has(`${r}.${f}`)) fields.set(`${r}.${f}`, v); writes.push(['add', r, f, v]); },
    set: async (r, f, v) => { fields.set(`${r}.${f}`, v); writes.push(['set', r, f, v]); },
  };
  const session = { uid: sessionUid, storage: { context: (name) => { assert.equal(name, PRESENCE_CONTEXT); return store; } } };
  return { writes, fields, client: { sessions: { ready: async () => {}, current: () => session } } };
}

test('presence writes version and time once a minute per session, and never throws', async () => {
  const f = fakeClient();
  const beat = presence({ version: '0.1.234', client: () => 'codex-mcp-client', connect: async () => f.client, everyMs: 60_000 });
  await beat(); await beat();
  assert.equal(PRESENCE_RECORD, LunaMcpAddOn.RECORD, 'the panel reads the record the server writes');
  assert.equal(f.fields.get('assistant.version'), '0.1.234');
  assert.match(f.fields.get('assistant.seenAt'), /^\d{4}-\d\d-\d\dT/);
  assert.equal(f.fields.get('assistant.client'), 'codex-mcp-client');
  assert.equal(f.writes.filter((w) => w[0] === 'set').length, 3, 'the second beat within a minute writes nothing');
  const logs = [];
  const broken = presence({ version: 'x', connect: async () => { throw new Error('LUNA closed'); }, log: (l) => logs.push(l) });
  await broken();
  assert.match(logs[0], /presence: LUNA closed/);
});

test('Add On bigger asks: the four routing set-ups, each a full request', () => {
  assert.deepEqual(LunaMcpAddOn.BIG_ASKS.map((b) => b.title), ['Split out the drums', 'Parallel compression', 'Vocal effects returns', 'Group and route']);
  for (const b of LunaMcpAddOn.BIG_ASKS) assert.ok(b.ask.length > 40);
});

test('Add On folder: from the icon path LUNA reports on Mac and Windows, else the default', () => {
  assert.equal(LunaMcpAddOn.folder('/test/build/luna-addon/icon.png', 'mac'), '/test/build/luna-addon');
  assert.equal(LunaMcpAddOn.folder('C:\\ProgramData\\Universal Audio\\LUNA\\Add Ons\\LUNA MCP\\icon.png', 'windows'), 'C:\\ProgramData\\Universal Audio\\LUNA\\Add Ons\\LUNA MCP');
  assert.equal(LunaMcpAddOn.folder('', 'windows'), LunaMcpAddOn.FALLBACK_DIRS.windows);
  assert.equal(LunaMcpAddOn.folder(undefined, 'mac'), LunaMcpAddOn.FALLBACK_DIRS.mac);
  assert.equal(LunaMcpAddOn.fileIn('/a/b', 'x.mcpb'), '/a/b/x.mcpb');
  assert.equal(LunaMcpAddOn.fileIn('C:\\a\\b', 'x.mcpb'), 'C:\\a\\b\\x.mcpb');
  assert.equal(LunaMcpAddOn.platform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows');
  assert.equal(LunaMcpAddOn.platform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'mac');
});
