// LUNA MCP: connect to LUNA, follow the focused session's presence record, and show
// setup, connection help and examples. Session activity and version comparisons come from logic.js.
//
// ?preview=intro|connected|chatgpt|update|nosession renders a state with sample data and no LUNA, for
// screenshots and design review; &platform=windows shows the Windows page, &app=claude|chatgpt a pick.

const $ = (id) => document.getElementById(id);
const SEEN_KEY = 'assistantSeen';
const APP_KEY = 'installApp';
const taskLinks = Array.from(document.querySelectorAll('.tasks a'));
const params = new URLSearchParams(location.search);
const preview = params.get('preview');
const platform = params.get('platform') === 'windows' ? 'windows' : LunaMcpAddOn.platform(navigator.userAgent);
// This Add On's folder: LUNA reports the icon's absolute path (links resolved) on Mac and Windows;
// until it has, the default install folder. The build puts both install files here.
let addonDir = LunaMcpAddOn.folder(null, platform);
const finder = platform === 'windows' ? 'File Explorer' : 'Finder';

let luna; let bundled = null; let presence = null; let hasSession = false;
let canReveal = Boolean(preview);
let startupMessage = preview ? '' : 'Connecting to LUNA…';
let seenBefore = false;
let chosen = null; // Honor a deliberate pick ahead of the default and suggested update.
try { chosen = localStorage.getItem(APP_KEY); } catch {}
try { seenBefore = localStorage.getItem(SEEN_KEY) === '1'; } catch {}

function paint() {
  if (presence?.version && !seenBefore) {
    seenBefore = true;
    try { localStorage.setItem(SEEN_KEY, '1'); } catch {}
  }
  const mode = LunaMcpAddOn.mode({ presence, seenBefore });
  const status = LunaMcpAddOn.status({ hasSession, presence, bundled });
  // A direct section link or a user's navigation takes precedence over the initial view.
  let section = taskLinks.find(link => link.hash === location.hash)?.hash.slice(1);
  if (!section) {
    section = 'setup';
    if (mode === 'working' && !status.update) section = hasSession ? 'requests' : 'connect';
  }
  for (const link of taskLinks) {
    const id = link.hash.slice(1);
    $(id).hidden = id !== section;
    if (id === section) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }

  const suggested = status.update && status.app ? status.app.toLowerCase() : 'claude';
  const selected = ['claude', 'chatgpt'].includes(chosen) ? chosen : suggested;
  for (const app of ['claude', 'chatgpt']) {
    $(`pick-${app}`).checked = app === selected;
    $(`how-${app}`).hidden = app !== selected;
  }
  for (const id of ['reveal', 'reveal-chatgpt', 'reinstall', 'reinstall-chatgpt']) $(id).disabled = !canReveal;

  $('status').hidden = !startupMessage && mode === 'intro' && hasSession && section !== 'connect';
  $('status').className = `state ${startupMessage ? 'idle' : status.tone}`;
  $('status-title').textContent = startupMessage || status.title;
  $('status-detail').textContent = startupMessage ? '' : status.detail;
  $('update-link').hidden = Boolean(startupMessage) || !status.update || section === 'setup';
  $('version').hidden = !bundled;
  $('version').textContent = bundled ? `Includes LUNA MCP ${bundled}` : '';
}

async function revealFile(name, messageId) {
  const file = LunaMcpAddOn.fileIn(addonDir, name);
  const message = $(messageId);
  message.textContent = '';
  if (preview) { message.textContent = `Preview only. The installer is at ${file}`; return; }
  if (!canReveal) { message.textContent = startupMessage; return; }
  try { await luna.gui.revealPath(file); }
  catch (e) { message.textContent = `Couldn’t open ${finder} (${e?.message ?? e}). The installer is at ${file}`; }
}

// The folder from LUNA's record of this Add On (its icon's absolute path).
async function findFolder() {
  try {
    await luna.gui.addOns.load();
    const me = luna.gui.addOns.byId(LunaMcpAddOn.CONTEXT);
    await me?.load?.();
    addonDir = LunaMcpAddOn.folder(me?.icon?.value, platform);
  } catch {}
}

// The presence record, read straight from the engine by path. The SDK's storage objects never see a
// record another client creates after they first loaded (live LUNA 3.1.2, 2026-12-04: load() and a
// fresh context object both stayed empty while a raw read returned it), so poll the path instead.
async function readPresence(session) {
  const node = await luna.raw.get(`${session.path}/storage/${LunaMcpAddOn.CONTEXT}`, { levels: 2, flatvalue: true, commands: false });
  const rec = (node?.children ?? []).find((c) => c.path === LunaMcpAddOn.RECORD || String(c.path).endsWith(`/${LunaMcpAddOn.RECORD}`))?.properties ?? {};
  return rec.version && rec.seenAt ? { version: rec.version, seenAt: rec.seenAt, client: rec.client ?? null } : null;
}

async function follow() {
  const session = luna.sessions.current();
  startupMessage = '';
  hasSession = Boolean(session);
  if (!session) { presence = null; paint(); return; }
  try { presence = await readPresence(session); } catch { presence = null; } // no record yet reads as an error
  paint();
}

async function main() {
  const chatgptFile = LunaMcpAddOn.CHATGPT_FILES[platform];
  $('reveal').onclick = () => revealFile(LunaMcpAddOn.CLAUDE_FILE, 'msg');
  $('reinstall').onclick = () => revealFile(LunaMcpAddOn.CLAUDE_FILE, 'footer-msg');
  $('reveal-chatgpt').onclick = () => revealFile(chatgptFile, 'msg');
  $('reinstall-chatgpt').onclick = () => revealFile(chatgptFile, 'footer-msg');
  $('reveal').textContent = `Show extension in ${finder}`;
  $('reveal-chatgpt').textContent = `Show installer in ${finder}`;
  $('file-manager').textContent = finder;
  if (platform === 'windows') $('chatgpt-run').textContent = 'The setup window downloads Node.js if needed.';
  for (const radio of document.querySelectorAll('input[name="assistant"]')) {
    radio.addEventListener('change', () => {
      chosen = radio.value;
      try { localStorage.setItem(APP_KEY, chosen); } catch {}
      $('msg').textContent = '';
      paint();
    });
  }
  $('skip').onclick = () => {
    seenBefore = true;
    try { localStorage.setItem(SEEN_KEY, '1'); } catch {}
  };
  window.addEventListener('hashchange', paint);
  // bundle.js sets this; Windows loads Add Ons from file://, where fetch() of a local file may fail.
  let bundle = globalThis.LUNA_MCP_BUNDLE;
  if (!bundle) {
    try { bundle = await (await fetch('bundle.json')).json(); } catch {}
  }
  bundled = bundle?.version ?? null;
  if (bundle?.hasDemo) {
    const clip = $('clip');
    clip.onerror = () => { clip.hidden = true; $('chat').hidden = false; };
    clip.src = 'demo.mp4';
    clip.hidden = false;
    $('chat').hidden = true;
  }

  if (preview) {
    const sample = { intro: [true, null, false], connected: [true, { version: bundled ?? '0.1.235', seenAt: new Date(Date.now() - 120_000).toISOString(), client: 'claude-ai' }, true],
      chatgpt: [true, { version: bundled ?? '0.1.235', seenAt: new Date(Date.now() - 120_000).toISOString(), client: 'codex-mcp-client' }, true],
      update: [true, { version: '0.1.229', seenAt: new Date(Date.now() - 3_600_000).toISOString(), client: 'claude-ai' }, true], nosession: [false, null, true] }[preview] ?? [true, null, false];
    [hasSession, presence, seenBefore] = sample;
    chosen = params.get('app') ?? chosen;
    bundled ??= '0.1.235';
    paint();
    return;
  }

  paint();
  for (;;) {
    try { luna = await Luna.connect(); break; }
    catch (e) {
      startupMessage = e instanceof Luna.NotRunning ? 'Waiting for LUNA…' : `Retrying the LUNA connection (${e?.message ?? e})…`;
      paint();
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  await findFolder();
  canReveal = true;
  startupMessage = 'Checking the open session…';
  paint();
  await luna.sessions.ready();
  luna.sessions.focused.onChange(follow);
  luna.sessions.items.onChange(follow);
  await follow();
  // Re-read the record every few seconds (one small local query) and keep "n min ago" current.
  setInterval(follow, 5_000);
}

main();
