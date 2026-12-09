// LUNA MCP: what the panel says and shows, from plain data, so tests need no DOM or LUNA.
//
// presence: the record the LUNA local MCP writes into the focused session's storage
//   (src/local/presence.js): { version, seenAt, client } or null when no assistant has used this session;
//   client is the MCP client's name (claude-ai, codex-mcp-client, ...).
// bundled: the version of the .mcpb this Add On carries (bundle.json).
// seenBefore: this Add On has seen an assistant in some session before (kept in the page's localStorage).

const LunaMcpAddOn = {
  CONTEXT: 'com.shawnist.luna-mcp',
  RECORD: 'assistant',

  // What an assistant can do, by the job a musician has in mind. Every example is a request the step
  // language carries out today (cold-start tested 2026-12-03 or covered by the eval cases).
  CAPABILITIES: [
    { job: 'Ask', what: 'what is on a track, soloed, muted or automated', examples: ['What’s on the lead vocal chain?', 'Is anything soloed or muted?'] },
    { job: 'Mix', what: 'levels, pan, mutes, sends and automation', examples: ['Turn the drums down 3 dB', 'Fade the vocal reverb out over bars 21 to 29'] },
    { job: 'Plug-ins', what: 'insert, bypass, presets, and what you own', examples: ['Put an LA-2A Silver on the bass', 'Which reverbs do I have?'] },
    { job: 'Arrange', what: 'tracks, buses, markers, loops, tempo, clips', examples: ['Loop bars 21 to 29 and play', 'Add a Bridge marker at bar 37'] },
    { job: 'MIDI', what: 'write and edit parts', examples: ['Write a Rhodes part: Bb, Gm, Eb, F, a bar each'] },
    { job: 'Render', what: 'bounce and export', examples: ['Bounce the drums to a new track'] },
  ],

  // Bigger asks: one request, a whole setup built and checked. Routing work that takes many clicks.
  BIG_ASKS: [
    { title: 'Split out the drums', ask: 'Put Superior Drummer on its own outputs: kick, snare, toms and overheads on separate tracks, all in a Drums folder' },
    { title: 'Parallel compression', ask: 'Add a Drum Crush bus with a hard-driven 1176 and send every drum track to it at \u221210\u00a0dB' },
    { title: 'Vocal effects returns', ask: 'Give the vocals a plate and a slap delay on their own returns, and fade the plate out in the last chorus' },
    { title: 'Group and route', ask: 'Route both guitars to a Guitars bus with an SSL compressor and take them off the main output' },
  ],

  // The example exchange shown before install, in place of a demo clip.
  EXCHANGE: {
    ask: 'Fade the vocal reverb out over the last chorus',
    answer: 'Done. Vox Lead’s send to the Plate now fades from −15 dB at bar 21 to silent at bar 29. I read it back to check, and Edit › Undo reverses it.',
  },

  // A version is 0.1.<commit count>; compare numerically part by part.
  compareVersions(a, b) {
    const pa = String(a).split('.').map(Number); const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d < 0 ? -1 : 1;
    }
    return 0;
  },
  ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
  },

  /** 'intro' until an assistant has been seen (here or in an earlier session), then 'working'. */
  mode({ presence, seenBefore }) {
    return presence?.version || seenBefore ? 'working' : 'intro';
  },

  // Where LUNA installs this Add On when it cannot say (package_name under the Add Ons folder).
  FALLBACK_DIRS: {
    mac: '/Library/Application Support/Universal Audio/LUNA/Add Ons/LUNA MCP',
    windows: 'C:\\ProgramData\\Universal Audio\\LUNA\\Add Ons\\LUNA MCP',
  },
  CLAUDE_FILE: 'LUNA MCP for Claude.mcpb',
  CHATGPT_FILES: { mac: 'Install LUNA MCP for ChatGPT.command', windows: 'Install LUNA MCP for ChatGPT.cmd' },

  /** This Add On's folder from the icon path LUNA reports (absolute, links resolved), else the default. */
  folder(iconPath, platform) {
    const m = /^(.*)[\\/][^\\/]+$/.exec(String(iconPath ?? ''));
    return m && m[1] ? m[1] : LunaMcpAddOn.FALLBACK_DIRS[platform === 'windows' ? 'windows' : 'mac'];
  },
  /** A file in a folder, with the folder's own separator. */
  fileIn(dir, name) { return `${dir}${dir.includes('\\') && !dir.includes('/') ? '\\' : '/'}${name}`; },
  /** 'windows' or 'mac' from the page's user agent. */
  platform(userAgent) { return /windows/i.test(String(userAgent ?? '')) ? 'windows' : 'mac'; },

  /** The app behind an MCP client name: 'Claude', 'ChatGPT', or null when unknown. */
  appName(client) {
    const c = String(client ?? '').toLowerCase();
    if (c.includes('claude')) return 'Claude';
    if (/codex|chatgpt|openai/.test(c)) return 'ChatGPT';
    return null;
  },

  /** The session records the last tool use, including the client and version used at the time. */
  status({ hasSession, presence, bundled, now = Date.now() }) {
    if (!hasSession) return { tone: 'idle', title: 'Open a session', detail: 'Open a LUNA session to try your assistant.' };
    if (!presence?.version || !presence?.seenAt) {
      return { tone: 'idle', title: 'No assistant activity recorded here', detail: '' };
    }
    const app = LunaMcpAddOn.appName(presence.client);
    const title = app ? `Last used with ${app}` : 'Last assistant activity';
    const seenAt = Date.parse(presence.seenAt);
    const when = Number.isFinite(seenAt) ? ` · ${LunaMcpAddOn.ago(now - seenAt)}` : '';
    const detail = `LUNA MCP ${presence.version}${when}`;
    if (presence.version !== 'dev' && bundled && LunaMcpAddOn.compareVersions(presence.version, bundled) < 0) {
      return { tone: 'warn', title, detail: `${detail}. Version ${bundled} is included in this Add On.`, update: true, app };
    }
    return { tone: 'idle', title, detail, app };
  },
};

globalThis.LunaMcpAddOn = LunaMcpAddOn;
