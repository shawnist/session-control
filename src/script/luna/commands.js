// LUNA's own commands, generically: studio.commands(search?) lists what the engine publishes (name,
// description, JSON-schema arguments) and studio.do(command, args) runs one, checked against that
// schema, with a receipt built from the change events LUNA sends while it runs. Nothing here is
// written per command: when LUNA adds or changes a command, this follows.
//
//   await studio.commands("marker")                       [{ name, scope, description, args, required }]
//   await studio.do("set_marker", { location: "bar 37", name: "Bridge" })
//   await studio.do("duplicate_tracks", { track_uid: ["Vox Lead"], include_content: false })
//
// Our own policy on top, and only this: session_uid is filled in; a track or bus name where a uid is
// expected becomes the uid; "bar N" where a tick is expected becomes the tick; destructive commands
// need { confirm: true }; and the receipt leaves out meters, undo bookkeeping and selection noise.

import { ActionError, requireCondition } from './errors.js';

// Where LUNA publishes commands, searched in this order.
const SCOPES = [
  { scope: 'session', path: (sid) => `/sessions/${sid}` },
  { scope: 'edit', path: (sid) => `/sessions/${sid}/contexts/main/commands` },
  { scope: 'workspace', path: () => '/workspace' },
  { scope: 'renders', path: () => '/renders' },
];
const DESTRUCTIVE = /(^|_)(delete|remove|clear|close|flatten|strip|cut|overwrite)(_|$)/;
// Meters, undo bookkeeping, selection, playhead and UI state (which commands are enabled, the selected
// track, console tabs) are not what a command did to the session.
const NOISE = /\/meters\/|\/device_sample$|\/can_(un|re)do$|\/undo_uid$|\/undo_queues\/|\/max_tick$|selection|\/focus|\/play_position$|\/position$|\/playhead|\/commands\/[^/]+\/enabled$|\/last_selected_track$|\/track_console_tabs$/;
const UID_ARG = /(^|_)(track|bus|channel|source|destination|before)(_uid)?$|_uid$/;
const TICK_ARG = /(^|_)(tick|location|start|stop|position)$/;
const QUIET_MS = 300;
const MAX_WAIT_MS = 2500;

const folded = (v) => String(v ?? '').trim().toLocaleLowerCase('en-US');

export function createCommands({ raw, session }) {
  let cache = null; // { sid, list }

  async function catalog() {
    const s = await session();
    if (cache?.sid === s.id) return { s, list: cache.list };
    const port = await raw();
    const list = [];
    for (const { scope, path } of SCOPES) {
      let node;
      try { node = await port.get(path(s.id), { properties: false, commands: true, children: false }); } catch { continue; }
      for (const c of node?.commands || []) {
        const p = c.properties?.parameters;
        list.push({
          name: c.path, scope, path: `${path(s.id)}/${c.path}`,
          description: p?.description ?? null,
          schema: p?.parameters ?? null,
        });
      }
    }
    cache = { sid: s.id, list };
    return { s, list };
  }

  const summary = (c) => ({
    name: c.name, scope: c.scope, description: c.description ?? '(LUNA publishes no description for this command)',
    args: c.schema?.properties ? Object.fromEntries(Object.entries(c.schema.properties)
      .filter(([k]) => k !== 'session_uid')
      .map(([k, v]) => [k, `${v.type ?? 'any'}${v.enum ? ` (${v.enum.join('|')})` : ''}${v.description ? `: ${v.description}` : ''}`])) : null,
    required: (c.schema?.required || []).filter((k) => k !== 'session_uid'),
  });

  /** LUNA's commands matching every word of the search (name or description), with their arguments. */
  async function commands(search) {
    const { list } = await catalog();
    const words = search ? folded(search).split(/\s+/).filter(Boolean) : [];
    const hits = list.filter((c) => words.every((w) => folded(c.name).includes(w) || folded(c.description).includes(w)));
    return hits.slice(0, 25).map(summary);
  }

  /**
   * Names to uids and bars to ticks, only where the schema says the argument is a uid or a tick.
   * Returns the arguments to send and the channel uids they name (the receipt is scoped to those).
   */
  async function resolveArgs(s, schema, args) {
    const props = schema?.properties || {};
    const out = {};
    const targets = new Set();
    let channels = null;
    const channelUid = async (v) => {
      if (typeof v !== 'string') return v;
      if (/^[0-9a-f]{32}$/.test(v)) { targets.add(v); return v; }
      if (!channels) {
        await s.tracks.reload(); await s.buses.reload();
        channels = [...s.tracks.items, ...s.buses.items];
      }
      const hits = channels.filter((c) => folded(c.name.value) === folded(v));
      requireCondition(hits.length === 1, hits.length ? 'ambiguous_channel' : 'unknown_channel',
        hits.length ? `${hits.length} channels are named ${JSON.stringify(v)}` : `No track or bus is named ${JSON.stringify(v)}`);
      targets.add(hits[0].id);
      return hits[0].id;
    };
    for (const [k, v] of Object.entries(args)) {
      const type = props[k]?.type;
      if (UID_ARG.test(k) && k !== 'session_uid') {
        out[k] = Array.isArray(v) ? await Promise.all(v.map(channelUid)) : await channelUid(v);
      } else if (TICK_ARG.test(k) && (type === 'int' || type === 'integer' || type === 'number') && typeof v === 'string') {
        const m = /^\s*bar\s+(\d+)\s*$/i.exec(v);
        requireCondition(m, 'invalid_args', `${k} takes a tick or "bar N", not ${JSON.stringify(v)}`);
        await s.musical.ready();
        out[k] = s.musical.timeline.tickAtBar(Number(m[1]));
      } else out[k] = v;
    }
    return { out, targets };
  }

  /** The arguments against LUNA's own schema: unknown names, missing required ones and wrong types. */
  function check(c, args) {
    const schema = c.schema;
    if (!schema?.properties) return; // LUNA publishes no schema: sent as given, and the receipt shows what happened
    const props = schema.properties;
    const unknown = Object.keys(args).filter((k) => !Object.hasOwn(props, k));
    requireCondition(!unknown.length, 'invalid_args', `${c.name} has no argument ${unknown.map((k) => JSON.stringify(k)).join(', ')}; it takes ${Object.keys(props).filter((k) => k !== 'session_uid').join(', ')}`);
    const missing = (schema.required || []).filter((k) => args[k] === undefined);
    requireCondition(!missing.length, 'invalid_args', `${c.name} needs ${missing.join(', ')}`);
    const ok = { string: (v) => typeof v === 'string', int: Number.isInteger, integer: Number.isInteger, number: (v) => typeof v === 'number' && Number.isFinite(v),
      bool: (v) => typeof v === 'boolean', boolean: (v) => typeof v === 'boolean', array: Array.isArray, object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v) };
    for (const [k, v] of Object.entries(args)) {
      const p = props[k];
      if (p?.type && ok[p.type] && !ok[p.type](v)) throw new ActionError('invalid_args', `${c.name} ${k} must be ${p.type}, got ${JSON.stringify(v)}`);
      if (p?.enum && !p.enum.includes(v)) throw new ActionError('invalid_args', `${c.name} ${k} must be one of ${p.enum.join(', ')}, got ${JSON.stringify(v)}`);
    }
  }

  /**
   * What changed, from LUNA's own events: objects added and removed, properties changed, reorders
   * folded. `targets` are the uids the command named; when there are any, only their changes are
   * listed and every other object's changes (a duplicate shifts every track's position; an insert
   * changes latency on hidden buses) fold into one `others` line, so the receipt stays readable.
   */
  function receipt(events, sid, targets = new Set()) {
    const base = `/sessions/${sid}`;
    const added = new Map(); const removed = new Set(); const changed = new Map(); const reordered = new Set();
    for (const e of events) {
      const path = e.path || '';
      if (NOISE.test(path)) continue;
      const rel = path.startsWith(base) ? path.slice(base.length) : path;
      const obj = /^\/(tracks|buses|markers|tempo_map|time_signatures|key_signatures|playlists|chords|sections)\/[^/]+/.exec(rel)?.[0] ?? rel.split('/').slice(0, 2).join('/');
      if (e.operation === 'added' && rel === obj) { added.set(obj, e.data?.properties ?? null); continue; }
      if (e.operation === 'removed' && rel === obj) { removed.add(obj); continue; }
      if (added.has(obj)) continue; // the new object's own subtree arriving
      const leaf = rel.slice(obj.length).replace(/^\//, '') || '(itself)';
      if (leaf === 'order') { reordered.add(obj); continue; }
      const value = e.data?.value ?? e.data?.properties ?? e.data;
      const m = changed.get(obj) || {};
      m[leaf] = typeof value === 'object' ? JSON.stringify(value)?.slice(0, 120) : value;
      changed.set(obj, m);
    }
    // A new object's own subtree arrives as changes too; it is part of "added", not a change.
    for (const obj of added.keys()) changed.delete(obj);
    // Changes on objects the command did not name are summarised, not listed.
    const others = { objects: 0, properties: new Set() };
    if (targets.size) {
      for (const [obj, props] of [...changed]) {
        if (targets.has(obj.split('/')[2])) continue;
        changed.delete(obj);
        others.objects++;
        for (const k of Object.keys(props)) others.properties.add(k);
      }
    }
    const name = (props) => props?.name ?? props?.track_name ?? null;
    return {
      added: [...added].map(([obj, p]) => ({ object: obj, ...(name(p) ? { name: name(p) } : {}), ...(p && !name(p) ? { properties: JSON.stringify(p).slice(0, 200) } : {}) })),
      removed: [...removed],
      changed: [...changed].slice(0, 20).map(([obj, props]) => ({ object: obj, ...Object.fromEntries(Object.entries(props).slice(0, 8)) })),
      ...(reordered.size ? { reordered: reordered.size } : {}),
      ...(changed.size > 20 ? { moreChanged: changed.size - 20 } : {}),
      ...(others.objects ? { others: { objects: others.objects, properties: [...others.properties].slice(0, 8) } } : {}),
    };
  }


  /** Run one LUNA command by name: checked against its schema, receipt from LUNA's change events. */
  async function run(name, args = {}, options = {}) {
    requireCondition(typeof name === 'string' && name.trim(), 'invalid_args', 'do takes a LUNA command name, e.g. do("set_marker", {...}); studio.commands("marker") lists them');
    requireCondition(args && typeof args === 'object' && !Array.isArray(args), 'invalid_args', 'do takes the command arguments as an object');
    const { s, list } = await catalog();
    const found = list.filter((c) => c.name === name.trim());
    if (!found.length) {
      const near = list.filter((c) => folded(c.name).includes(folded(name).split('_')[0])).slice(0, 8).map((c) => c.name);
      throw new ActionError('unknown_command', `LUNA has no command ${JSON.stringify(name)}${near.length ? `; similar: ${near.join(', ')}` : ''}; studio.commands("<words>") searches them`);
    }
    const c = found[0];
    if (DESTRUCTIVE.test(c.name)) requireCondition(options.confirm === true, 'needs_confirm', `${c.name} is destructive; ask the musician, then call do("${c.name}", args, { confirm: true })`);
    const { out: resolved, targets } = await resolveArgs(s, c.schema, args);
    const sent = { ...(c.schema?.properties?.session_uid || c.scope === 'session' ? { session_uid: s.id } : {}), ...(c.name === 'new_track' ? { uid: s.id } : {}), ...resolved };
    if (c.schema?.properties && !c.schema.properties.session_uid) delete sent.session_uid;
    check(c, sent);
    const port = await raw();
    const events = [];
    let last = Date.now();
    const off = port.subscribe(`/sessions/${s.id}`, (e) => { events.push(e); if (!NOISE.test(e.path || '')) last = Date.now(); }, { recursive: true });
    const t0 = Date.now();
    let reply; let error;
    try { reply = await port.post(c.path, sent); } catch (e) { error = e; }
    // Wait until LUNA goes quiet (or the cap), so the receipt holds the command's whole effect.
    last = Date.now();
    while (Date.now() - last < QUIET_MS && Date.now() - t0 < MAX_WAIT_MS) await new Promise((r) => setTimeout(r, 50));
    off();
    const r = receipt(events, s.id, targets);
    const ms = Date.now() - t0;
    if (error) return { status: 'failed', command: c.name, sent: redact(sent, s.id), error: { code: error.code ?? 'engine_error', message: String(error.message).replaceAll(s.id, '<session>') }, receipt: r, ms };
    const nothing = !r.added.length && !r.removed.length && !r.changed.length && !r.reordered;
    return {
      status: nothing ? 'unconfirmed' : 'applied', command: c.name, sent: redact(sent, s.id),
      ...(reply !== null && reply !== undefined ? { reply } : {}),
      receipt: r, ...(nothing ? { note: 'LUNA accepted the command but reported no change; check the session before telling the musician it is done' } : {}), ms,
    };
  }

  const redact = (sent, sid) => Object.fromEntries(Object.entries(sent).filter(([k]) => !(k === 'session_uid' || (k === 'uid' && sent[k] === sid))));

  return { commands, do: run, forget: () => { cache = null; } };
}
