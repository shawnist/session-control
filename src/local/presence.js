// Presence: after an assistant uses this server, note it in the focused LUNA session's storage so
// the "LUNA MCP" Add On (addon/) can say which app is connected and whether it is up to date. One
// small non-undoable record per session (context com.shawnist.luna-mcp, record "assistant":
// version, seenAt, client), written at most once a minute; it is saved with the session. client is
// the MCP client's name from initialize (claude-ai, codex-mcp-client, ...).
// Best effort: a failure is logged and never affects the tool call that triggered it.

import { Luna } from '../sdk.js';

export const PRESENCE_CONTEXT = 'com.shawnist.luna-mcp';
export const PRESENCE_RECORD = 'assistant';

export function presence({ host = '127.0.0.1', version, client: clientName = () => null, log = () => {}, everyMs = 60_000, connect = (o) => Luna.connect(o) } = {}) {
  let client = null;
  let busy = false;
  const last = new Map();
  return async function beat() {
    if (busy) return;
    busy = true;
    try {
      client ??= await connect({ host });
      await client.sessions.ready();
      const s = client.sessions.current();
      if (!s) return;
      const now = Date.now();
      if (now - (last.get(s.uid) ?? 0) < everyMs) return;
      const store = s.storage.context(PRESENCE_CONTEXT);
      await store.load();
      const fields = { version, seenAt: new Date(now).toISOString(), client: clientName() ?? 'unknown' };
      for (const [field, value] of Object.entries(fields)) {
        await store.add(PRESENCE_RECORD, field, value);
        await store.set(PRESENCE_RECORD, field, value);
      }
      last.set(s.uid, now);
    } catch (e) {
      log(`presence: ${e?.message ?? e}`);
      try { await client?.close?.(); } catch {}
      client = null;
    } finally {
      busy = false;
    }
  };
}
