// Operation grammar and execution for studio_steps.
//
//   set luna/rhodes/mute on                     one control: "-3 dB", "30%", "on", 45, {by: -3 dB},
//   set luna/bass-di/volume {by: -3 dB}          {step: 1}, {normalized: 0.5}, {value: 4}
//   set {luna/rhodes/mute: on, luna/vox-lead/pan: -30%}    several controls at once (LUNA pans
//                                               in percent become LUNA's own "30L" / "C" / "30R")
//   insert "Vox BV" "LA-2A Silver Compressor"   append a plug-in; add `instrument` for the instrument slot
//   remove "Bass DI" "1176 Rev A Compressor"
//   new-track "Sub Bass" instrument stereo "Moog Minimoog Synth"   type, format and instrument optional
//                                               (an instrument track defaults to stereo; say mono for a mono instrument)
//   play | stop | record | locate 5 | locate Verse     (or "transport play", "transport locate 5")
//   loop 21 29                                  loop bars 21 to 29 and turn looping on
//   new-bus Guitars [mono|stereo]               route "Gtr L" -> Guitars   send "Vox BV" -> Plate -18 dB
//   tempo 120 · key Bb major · time-signature 3/4 [at bar 9] · marker Bridge 37
//   rename "Synth Pad" "Strings Pad" · bypass "Vox Lead" "Pultec EQP-1A EQ" [on|off]
//   bypass luna/vox-lead/pultec-eqp-1a [on|off] · unbypass luna/vox-lead/pultec-eqp-1a   by its sheet path
//   duplicate "Vox Lead" as "Vox Double" [with content]   plug-ins and sends come along; clips only with content
//   automate luna/main-output/volume 0 dB at bar 25 -> -inf at bar 29   breakpoints, read back, lane set to Read:
//                                               volume, send-N-volume (dB, -inf), pan/left-pan/right-pan (30L, C, 15R),
//                                               plug-in controls (display values); read-automation reads a lane
//   read luna/vox-lead/volume                   a fresh read, nothing written
//
// Tracks are a name ("Vox BV"), a readable path or slug (luna/vox-bv, vox-bv) or a track uid. Quote
// names with spaces.
//
// Every step's syntax is checked before anything runs; malformed syntax rejects the whole list.
// Runtime validation is not atomic: a failed step can leave earlier writes applied. Consecutive
// set steps run concurrently within a batch, so other controls in that batch can still apply.
// A failed batch/step stops later groups (reported skipped), without automatic rollback.
// Consecutive `set` steps go out as one studio.set batch: supported changes share an undo entry.
// Undo is bounded in-memory recovery, may be partial, and is not a durable whole-tone snapshot.
// After a batch, every written control is read back again, so a write that a later one undid (exclusive record arm, a
// linked control) is reported, and an absolute target that landed on a nearby step ("asked 3,
// got 3.5") is reported as failed, with the requested and actual values. Structural and transport steps use the
// verified LUNA helpers (src/script/luna/api.js) and session steps (src/script/luna/session-steps.js),
// which read back independently. A list with a structural step (insert, remove, replace, new-track,
// duplicate, preset, bypass, routing) ends with `tracks`: one fresh read of each touched track's
// path, name, type, levels, flags and plug-ins, so a compound set-up needs no second call to confirm
// what it left behind.

import { DeviceError } from '../devices/errors.js';
import { parseDisplay, toleranceAgainst } from '../devices/display.js';
import { effectSummary } from './luna/effect-summary.js';
import { lanePath, panPosition, LANE_PATHS } from './luna/automation-lanes.js';
import { controlOptionsSummary } from './control-options.js';
import { sayLine } from './say.js';

const STEPS_MAX = 64;
const SET_CHUNK = 64; // studio.set's own limit per call (src/script/bindings.js SET_MAX)
const TRANSPORT = new Set(['play', 'stop', 'record', 'locate']);
const TRACK_TYPES = new Set(['audio', 'instrument', 'midi_matrix', 'video']);
const FORMATS = new Set(['mono', 'stereo']);
// In the step language, not built yet. Rejected up front, so nothing in the list runs half-way.
const NOT_YET = {
  undo: 'undo (use the undo tool)', 'save-recipe': 'recipes',
  command: 'raw LUNA commands (use studio.do or a script)',
};
const CORE_VERBS = 'set, insert, remove, new-track, new-bus, route, send, rename, bypass, duplicate, automate, play, stop, record, locate, loop, tempo, key, time-signature, marker, read';

// Other modules add verbs (src/script/luna/edit-steps.js: clips, notes, markers, colour, chords):
//   registerSteps({ verb: { parse({ i, args, rest, text, invalid, numeric, unquote }) -> fields,
//                           run(parsed, deps) -> receipt { status, ... }, structural?: true } })
// A structural verb forgets the cached track list after it runs.
const EXTRA = new Map();
export function registerSteps(defs) { for (const [verb, def] of Object.entries(defs)) EXTRA.set(verb, def); }
const verbList = () => `${CORE_VERBS}${EXTRA.size ? `, ${[...EXTRA.keys()].join(', ')}` : ''}`;

// The core grammar in one line each, for reference({ topic: "steps" }); the other verbs print their
// own usage lines from the registry, so the printed grammar is always the one that runs.
const CORE_GRAMMAR = [
  'set <path> <value> · set {<path>: <value>, ...}      "-3 dB", "30%", on/off, 45, {by: -3 dB}, {step: 1}, {normalized: 0.5}; consecutive sets are concurrent batches of up to 64 controls; supported changes share an undo entry per batch',
  'read <path>                                          a fresh read of a control, a track or a plug-in (lists its controls)',
  'insert <track|bus> <plug-in> [instrument]           append a plug-in; add instrument for the instrument slot',
  'remove <track|bus> <plug-in>',
  'new-track <name> [audio|instrument|midi_matrix] [mono|stereo] [<instrument plug-in>]   an instrument track defaults to stereo',
  'new-bus <name> [mono|stereo] · route <track> -> <bus> · send <track> -> <bus> [<level>]',
  'rename <track> <name> · duplicate <track> [as <name>] [with content]',
  'bypass <track> <plug-in> [on|off] · bypass <plug-in path> [on|off] · unbypass <plug-in path>   the sheet marks a bypassed plug-in "bypassed"',
  'automate <path> <value> at bar <n> -> <value> at bar <m>   breakpoints replacing that bar range, read back, lane set to Read: volume and send-N-volume in dB or -inf, pan / left-pan / right-pan as 30L, C, 15R, plug-in controls in display values (read them with read-automation)',
  'play · stop · record · locate <bar|marker> · loop <from bar> <to bar> · loop off',
  'tempo <bpm> · key <Bb major> · time-signature 3/4 [at bar <n>] · marker <name> <bar>',
];

/** The whole step grammar as text: core verbs, then every registered verb with its usage line. */
export function stepGrammar() {
  const extra = [...EXTRA.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([verb, def]) => `${verb.padEnd(20)} ${def.usage ?? ''}`.trimEnd());
  return [
    'Steps: one line each. Syntax is checked for the whole list before execution; malformed syntax writes nothing.',
    'Runtime execution is not atomic: earlier changes remain, and other controls in a concurrent set batch may apply even if one fails. Later steps are skipped after failure; there is no automatic rollback.',
    'Undo covers supported recorded changes in bounded in-memory history, may be partial, and is not a durable whole-tone snapshot. Inspect recovery receipts before claiming a complete rollback.',
    'Tracks by name, readable path (luna/vox-lead) or uid; buses answer like tracks. A name as the musician says it ("lead vocal" for Vox Lead, set "lead vocal"/pan 30L) is taken when only one track fits, and an unknown name answers with the session\'s track names. Plug-in names need not be exact. Destructive verbs end with "confirmed".',
    'A result that changed anything starts with `say`: the one-line account of what changed, with every failure in it as NOT DONE.',
    '', 'Core:', ...CORE_GRAMMAR.map((l) => `  ${l}`), '', 'More verbs (usage lines are the grammar):', ...extra.map((l) => `  ${l}`),
  ].join('\n');
}

// ---- parsing ------------------------------------------------------------------------------------

const invalid = (i, message) => new DeviceError('invalid', `step ${i + 1}: ${message}`);

/** Split on whitespace, keeping "quoted names" and {braced values} whole. */
function tokens(text) {
  const out = [];
  let cur = ''; let quote = null; let depth = 0; let started = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
      continue;
    }
    if ((ch === '"' || ch === "'") && depth === 0) { quote = ch; started = true; continue; }
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (started) { out.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += ch; started = true;
  }
  if (quote || depth !== 0) return null;
  if (started) out.push(cur);
  return out;
}

/** Split "a: 1, b: {by: 2}" at top-level commas. */
export function topLevel(text, sep) {
  const parts = [];
  let cur = ''; let depth = 0; let quote = null; let escaped = false;
  for (const ch of text) {
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      cur += ch; continue;
    }
    // A quote starts a token; an apostrophe inside 16' is a display suffix.
    if ((ch === '"' || ch === "'") && (!cur.trim() || /[\s:{,]$/.test(cur))) { quote = ch; cur += ch; continue; }
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (ch === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (quote || depth !== 0) throw new DeviceError('invalid', 'unbalanced quote or brace in value map');
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

const unquote = (s) => {
  if (s.startsWith('"')) { try { return JSON.parse(s); } catch {} }
  return /^(["']).*\1$/.test(s) ? s.slice(1, -1).replace(/\\(['\\])/g, '$1') : s;
};
/** A control path as written, with a quoted track name inside it unquoted: "Lead Vocal"/pan -> Lead Vocal/pan. */
const pathText = (s) => (/^(["']).*\1$/.test(s) && !/["']\//.test(s) ? unquote(s) : s.replace(/(["'])([^"']*)\1/g, '$2'));
const numeric = (s) => (/^[+-]?\d+(\.\d+)?$/.test(s) ? Number(s) : null);

/** A set value as the step language writes it, as studio.set takes it. */
export function parseValue(raw) {
  const text = raw.trim();
  if (!text) return undefined;
  if (text.startsWith('{')) {
    try { return JSON.parse(text); } catch {}
    const m = /^\{\s*(by|step|normalized|value)\s*:\s*(.+?)\s*\}$/.exec(text);
    if (!m) return undefined;
    const inner = unquote(m[2]);
    if (m[1] === 'step' || m[1] === 'normalized') { const n = numeric(inner); return n === null ? undefined : { [m[1]]: n }; }
    return { [m[1]]: inner };
  }
  // Kept as written: "-6.0" asks for a tenth-of-a-dB match, "-6" for a whole one (control.js setTo).
  const v = unquote(text);
  if (/^(on|true)$/i.test(v)) return 'on';
  if (/^(off|false)$/i.test(v)) return 'off';
  return v;
}

/** A whole-number fader or send level ("-6", "-6 dB") asks for a tenth-of-a-dB match ("-6.0"), not
 * the half-dB a bare integer means to control.js setTo. */
function levelPrecision(path, value) {
  if (!/^luna\/[^/]+\/((send-\d+-)?(volume|gain))$/i.test(path) || typeof value !== 'string') return value;
  const m = /^\s*([+-]?\d+)\s*(db)?\s*$/i.exec(value);
  return m ? `${m[1]}.0${m[2] ? ' dB' : ''}` : value;
}

/** LUNA shows pan as "30L", "C", "15R"; the step language says -30%, 0%, +15%. */
function lunaPan(path, value) {
  if (!/^luna\/[^/]+\/(pan|send-\d+-pan)$/i.test(path) || typeof value !== 'string') return value;
  const m = /^\s*([+-]?)(\d+(?:\.\d+)?)\s*%\s*$/.exec(value);
  if (!m) return value;
  const n = Number(m[2]);
  return n === 0 ? 'C' : `${m[2]}${m[1] === '-' ? 'L' : 'R'}`;
}

function parseSet(i, rest) {
  const text = rest.trim();
  if (text.startsWith('{')) {
    if (!text.endsWith('}')) throw invalid(i, 'set {…} is missing its closing brace');
    const entries = topLevel(text.slice(1, -1), ',').map((pair) => {
      const at = pair.indexOf(':');
      if (at < 0) throw invalid(i, `"${pair}" needs "path: value"`);
      const path = pathText(pair.slice(0, at).trim());
      const value = parseValue(pair.slice(at + 1));
      if (!path.includes('/')) throw invalid(i, `"${path}" is not a control path like luna/vocal/volume`);
      if (value === undefined) throw invalid(i, `no value for ${path}`);
      return [path, levelPrecision(path, lunaPan(path, value))];
    });
    if (!entries.length) throw invalid(i, 'set {} has no controls');
    return { verb: 'set', values: entries };
  }
  // The path may carry a quoted track name with spaces: set "Lead Vocal"/pan 30L.
  const m = /^((?:"[^"]*"|'[^']*'|[^\s"'])+)\s+(.+)$/s.exec(text) ?? /^(\S+)\s+(.+)$/s.exec(text);
  if (!m) throw invalid(i, 'set takes a control path and a value, e.g. set luna/vocal/volume -3 dB');
  const path = pathText(m[1]);
  if (!path.includes('/')) throw invalid(i, `"${path}" is not a control path like luna/vocal/volume`);
  const value = parseValue(m[2]);
  if (value === undefined) throw invalid(i, `can't read the value "${m[2].trim()}"`);
  // "set luna/vox-lead/pultec-eqp-1a-eq/bypass on": a plug-in's bypass is the bypass step.
  const bypassAlias = /^(luna\/[^/]+\/[^/]+)\/bypass$/i.exec(path);
  if (bypassAlias && /^(on|off|true|false)$/i.test(String(value).trim())) return { verb: 'bypass', path: bypassAlias[1], bypassed: /^(on|true)$/i.test(String(value).trim()) };
  return { verb: 'set', values: [[path, levelPrecision(path, lunaPan(path, value))]] };
}

/**
 * The loaded plug-in a Track Sheet path names (luna/<track>/<plug-in>), pinned to its slot so two
 * of the same plug-in on one track cannot be confused.
 */
async function pluginAtPath(path, deps) {
  let fx;
  try { fx = await deps.describe(path); } catch (e) { throw new DeviceError('not_found', `${path}: ${errorOf(e).message}; read the Track Sheet for plug-in paths`); }
  if (fx?.kind !== 'effect' || !fx.plugin) throw new DeviceError('invalid', `${path} is not a loaded plug-in; bypass takes a plug-in path from the Track Sheet, e.g. luna/vox-lead/pultec-eqp-1a`);
  const track = await deps.resolveTrack(path.split('/').slice(0, 2).join('/'));
  return deps.plugin(track, fx.plugin, { slot: fx.slot });
}

// Verbs whose track must already exist and whose effect undo reverses: a spoken name is matched
// for these. Deleting verbs keep exact names, and verbs that may name a new track are left alone.
const SPOKEN_TRACK_VERBS = new Set(['insert', 'remove', 'replace', 'bypass', 'preset', 'presets', 'next-preset', 'previous-preset',
  'route', 'unroute', 'send', 'unsend', 'rename', 'duplicate', 'write-notes', 'read-notes', 'velocity', 'transpose', 'track-preset']);
const LUNA_PATH_VERBS = new Set(['read', 'reset', 'automate', 'read-automation', 'clear-automation', 'bypass', 'preset', 'presets', 'next-preset', 'previous-preset']);

/** One step string as { verb, ... }; throws DeviceError invalid with the step number. */
export function parseStep(step, i) {
  if (typeof step !== 'string' || !step.trim()) throw invalid(i, 'each step is a nonempty string');
  const text = step.trim();
  const head = /^(\S+)\s*(.*)$/s.exec(text);
  let verb = head[1].toLowerCase();
  let rest = head[2];
  if (verb === 'transport') {
    const t = /^(\S+)\s*(.*)$/s.exec(rest.trim());
    if (!t) throw invalid(i, 'transport takes play, stop, record or locate');
    verb = t[1].toLowerCase(); rest = t[2];
    if (!TRANSPORT.has(verb) && verb !== 'loop') throw invalid(i, `transport takes play, stop, record, locate or loop, not "${t[1]}"`);
  }
  if (Object.hasOwn(NOT_YET, verb)) throw invalid(i, `${NOT_YET[verb]} isn't supported by steps yet; nothing in this list was run`);
  if (verb === 'set') return { ...parseSet(i, rest), text };
  const args = tokens(rest);
  if (args === null) throw invalid(i, 'unbalanced quote or brace');
  switch (verb) {
    case 'play': case 'stop': case 'record':
      if (args.length) throw invalid(i, `${verb} takes no arguments`);
      return { verb, text };
    case 'locate': {
      const a = args[0]?.toLowerCase() === 'bar' ? args.slice(1) : args;
      if (!a.length) throw invalid(i, 'locate takes a bar number or a marker name, e.g. locate 5 or locate Verse');
      const bar = a.length === 1 ? numeric(a[0]) : null;
      if (bar !== null) {
        if (!Number.isInteger(bar) || bar < 1) throw invalid(i, 'locate takes a whole bar number from 1');
        return { verb, bar, text };
      }
      return { verb, marker: a.join(' '), text };
    }
    case 'loop': {
      if (args.length === 1 && args[0].toLowerCase() === 'off') return { verb, off: true, text };
      const bars = args.map((a) => numeric(a)).filter((n) => n !== null);
      if (bars.length !== 2 || !bars.every((n) => Number.isInteger(n) && n >= 1) || bars[0] >= bars[1]) throw invalid(i, 'loop takes a start and end bar, e.g. loop 21 29');
      return { verb, from: bars[0], to: bars[1], text };
    }
    case 'new-bus': {
      const [name, format, extra] = args;
      if (!name || extra || (format && !FORMATS.has(format.toLowerCase()))) throw invalid(i, 'new-bus takes a name and optionally mono or stereo, e.g. new-bus "Drum Bus" stereo');
      return { verb, name, format: format?.toLowerCase() || 'stereo', text };
    }
    case 'route': case 'send': {
      const a = args.filter((x) => x !== '->' && x.toLowerCase() !== 'to');
      if (verb === 'route') {
        const also = a.length === 3 && a[2].toLowerCase() === 'also';
        if (a.length !== 2 && !also) throw invalid(i, 'route takes a track and a bus, e.g. route "Gtr L" -> Guitars (add "also" to keep the current destinations); quote names with spaces');
        return { verb, track: a[0], bus: a[1], ...(also ? { also: true } : {}), text };
      }
      if (a.length < 3) throw invalid(i, 'send takes a track, a bus and a level, e.g. send "Vox BV" -> Plate -18 dB');
      const level = a.slice(2).join(' ');
      if (!/^[+-]?\d+(\.\d+)?(\s*db)?$/i.test(level)) throw invalid(i, `send level must be in dB, e.g. -18 dB, not "${level}"`);
      return { verb, track: a[0], bus: a[1], level, text };
    }
    case 'tempo': {
      const a = args.filter((x) => x.toLowerCase() !== 'bpm');
      const at = a.findIndex((x) => x.toLowerCase() === 'at');
      const barPart = at >= 0 ? a.slice(at + 1).filter((x) => x.toLowerCase() !== 'bar') : [];
      const bar = at >= 0 ? (barPart.length === 1 ? numeric(barPart[0]) : null) : 1;
      const bpm = (at >= 0 ? a.slice(0, at) : a).length === 1 ? numeric((at >= 0 ? a.slice(0, at) : a)[0]) : null;
      if (bpm === null || bpm < 20 || bpm > 999) throw invalid(i, 'tempo takes a BPM from 20 to 999, e.g. tempo 120 or tempo 104 at bar 21');
      if (!Number.isInteger(bar) || bar < 1) throw invalid(i, 'tempo at takes a bar number, e.g. tempo 104 at bar 21');
      return { verb, bpm, bar, text };
    }
    case 'key':
      if (!args.length) throw invalid(i, 'key takes a key, e.g. key Bb major');
      return { verb, key: args.join(' '), text };
    case 'time-signature': {
      const m = /^(\d+)\/(\d+)$/.exec(args[0] || '');
      const at = args.slice(1).filter((x) => !['at', 'bar'].includes(x.toLowerCase()));
      const bar = at.length ? numeric(at[0]) : 1;
      if (!m || at.length > 1 || !Number.isInteger(bar) || bar < 1) throw invalid(i, 'time-signature takes n/d and optionally a bar, e.g. time-signature 3/4 at bar 9');
      return { verb, numerator: Number(m[1]), denominator: Number(m[2]), bar, text };
    }
    case 'marker': {
      const a = args.filter((x) => !['at', 'bar'].includes(x.toLowerCase()));
      const bar = a.length === 2 ? numeric(a[1]) : null;
      if (!Number.isInteger(bar) || bar < 1) throw invalid(i, 'marker takes a name and a bar, e.g. marker Bridge 37; quote names with spaces');
      return { verb, name: a[0], bar, text };
    }
    case 'rename':
      if (args.length !== 2) throw invalid(i, 'rename takes a track and its new name, e.g. rename "Synth Pad" "Strings Pad"');
      return { verb, track: args[0], name: args[1], text };
    case 'bypass': case 'unbypass': {
      const last = args[args.length - 1]?.toLowerCase();
      // "bypass luna/bass-di/1176-rev-a-compressor [on|off]": the plug-in by the path the sheet shows.
      // A track path followed by a plug-in name ("bypass luna/main-output 1176 off") is the track form.
      const pathFlag = args.length === 2 && (last === 'on' || last === 'off') ? last : null;
      const usage = `${verb} takes a plug-in path from the Track Sheet, e.g. bypass luna/vox-lead/pultec-eqp-1a [on|off], or a track and a plug-in, e.g. bypass "Vox Lead" "Pultec EQP-1A EQ"`;
      const segs = args[0]?.includes('/') ? args[0].split('/').length : 0;
      if (segs === 3 && /^luna\//i.test(args[0])) {
        if (args.length !== (pathFlag ? 2 : 1)) throw invalid(i, usage);
        return { verb: 'bypass', path: args[0], bypassed: verb === 'bypass' ? pathFlag !== 'off' : false, text };
      }
      if (segs > 3 || (segs > 0 && (args.length === 1 || pathFlag))) throw invalid(i, usage);
      const flag = args.length === 3 && (last === 'on' || last === 'off') ? last : null;
      const a = flag ? args.slice(0, 2) : args;
      if (a.length !== 2) throw invalid(i, `${verb} takes a track and a plug-in, e.g. bypass "Vox Lead" "Pultec EQP-1A EQ"`);
      return { verb: 'bypass', track: a[0], plugin: a[1], bypassed: verb === 'bypass' ? flag !== 'off' : false, text };
    }
    case 'read':
      if (args.length !== 1) throw invalid(i, 'read takes one path, e.g. read luna/vocal/volume');
      return { verb, path: args[0], text };
    case 'duplicate': {
      const usage = 'duplicate takes a track, optionally as "<new name>" and with content, e.g. duplicate "Vox Lead" as "Vox Double"';
      if (!args.length) throw invalid(i, usage);
      const [track, ...more] = args;
      let name; let content = false; let n = 0;
      if (more[n]?.toLowerCase() === 'as') { name = more[n + 1]; if (name === undefined) throw invalid(i, usage); n += 2; }
      if (more[n]?.toLowerCase() === 'with' && more[n + 1]?.toLowerCase() === 'content') { content = true; n += 2; }
      else if (more[n]?.toLowerCase() === 'with-content') { content = true; n += 1; }
      if (n !== more.length) throw invalid(i, usage);
      return { verb, track, name, content, text };
    }
    case 'automate': {
      const usage = 'automate takes a volume, pan, send level or plug-in control path and values at bars, e.g. automate luna/vox/volume 0 dB at bar 1 -> -inf at bar 3 · automate luna/vox/pan 30L at bar 5 -> C at bar 9 · automate luna/vox/send-1-volume -12 dB at bar 1 -> -inf at bar 2 · automate luna/pad/polymax/filter-cutoff-freq "400 Hz" at bar 1 -> "2.5 k" at bar 3';
      // Also "automate "Gtr L" pan 60L at bar 1 -> ...": a track and a mixer control word.
      const word = /^(volume|gain|pan|left-pan|right-pan|send-\d+-volume|send-\d+-pan)$/i;
      const pair = args[0] && !args[0].includes('/') && word.test(args[1] ?? '');
      const path = pair ? `${args[0]}/${args[1]}` : args[0];
      if (!path || !path.includes('/')) throw invalid(i, usage);
      const lane = lanePath(path);
      if (!lane) throw invalid(i, `automate takes ${LANE_PATHS}, not "${path}"; ${usage}`);
      // The path as written may be longer than the path: automate "lead vocal"/send-1-volume … carries quotes.
      const written = /^((?:"[^"]*"|'[^']*'|[^\s"'])+)/.exec(rest.trim())?.[1] ?? path;
      const after = pair ? rest.trim().slice(rest.trim().indexOf(args[1], rest.trim().indexOf(args[0]) + args[0].length) + args[1].length) : rest.trim().slice(written.length);
      const points = after.split('->').map((seg) => {
        const m = /^\s*(.+?)\s+at\s+(?:bar\s+)?(\d+)\s*$/i.exec(seg);
        if (!m) throw invalid(i, `can't read the point "${seg.trim()}"; ${usage}`);
        const value = unquote(m[1].trim()); const bar = Number(m[2]);
        if (lane.kind === 'parameter') return { value, bar };
        if (lane.kind === 'pan') {
          if (panPosition(value) === null) throw invalid(i, `can't read the pan "${value}" in "${seg.trim()}"; pans are 30L, C or 15R (or -30%, 0%, +15%)`);
          return { value, bar };
        }
        const db = /^(-\s*(?:inf(?:inity)?|∞)|[+-]?\d+(?:\.\d+)?)\s*(?:db)?$/i.exec(value);
        if (!db) throw invalid(i, `can't read the point "${seg.trim()}"; ${usage}`);
        return { value: /inf|∞/i.test(db[1]) ? -Infinity : Number(db[1]), bar };
      });
      for (let k = 1; k < points.length; k++) if (points[k].bar <= points[k - 1].bar) throw invalid(i, 'automate points must go forward in bars');
      if (points.some((p) => p.bar < 1)) throw invalid(i, 'automate bars start at 1');
      return { verb, path, points, text };
    }
    case 'insert': case 'remove': {
      const instrument = args[args.length - 1]?.toLowerCase() === 'instrument' && args.length === 3;
      const a = instrument ? args.slice(0, 2) : args;
      if (a.length === 3 && a[2].toLowerCase() === 'after') throw invalid(i, 'insert always appends after the last plug-in; "after" is not supported');
      if (a.length !== 2) throw invalid(i, `${verb} takes a track and a plug-in, e.g. ${verb} "Vox BV" "LA-2A Silver Compressor"; quote names with spaces`);
      if (instrument && verb === 'remove') throw invalid(i, 'remove takes a track and a plug-in');
      return { verb, track: a[0], plugin: a[1], ...(instrument ? { slot: 'instrument' } : {}), text };
    }
    case 'new-track': {
      if (!args.length) throw invalid(i, 'new-track takes a name, e.g. new-track "Sub Bass" instrument "Moog Minimoog Synth"');
      const [name, ...more] = args;
      let type; let format; let instrument;
      for (const a of more) {
        const l = a.toLowerCase();
        if (TRACK_TYPES.has(l) && !type) type = l;
        else if (FORMATS.has(l) && !format) format = l;
        else if (!instrument) instrument = a;
        else throw invalid(i, `unexpected "${a}"; quote names with spaces`);
      }
      if (instrument && type !== 'instrument') throw invalid(i, `"${instrument}" is an instrument; say new-track "${name}" instrument "${instrument}"`);
      return { verb, name, type, format, instrument, text };
    }
    default: {
      const def = EXTRA.get(verb);
      if (!def) throw invalid(i, `unknown step "${head[1]}"; steps are ${verbList()}`);
      return { verb, ...def.parse({ i, args, rest, text, invalid: (m) => invalid(i, m), numeric, unquote }), text };
    }
  }
}

// ---- running ------------------------------------------------------------------------------------

const errorOf = (e) => ({
  code: e?.reason || e?.code || 'internal',
  message: e?.reason && typeof e.message === 'string' && e.message.startsWith(`${e.reason}: `) ? e.message.slice(e.reason.length + 2) : String(e?.message ?? e),
  ...(e?.effect === 'unknown' ? { outcome: 'unknown: inspect the session before retrying' } : {}),
});

/** Return a comparable unmet absolute display target; other intents are checked by the device. */
export function unmetTarget(value, after) {
  const asked = parseDisplay(value);
  const shown = parseDisplay(after?.display);
  if (!asked || !shown) return null;
  if (asked.unit && shown.unit && asked.unit.toLowerCase() !== shown.unit.toLowerCase()) return null;
  if (asked.value === shown.value) return null;
  const tolerance = toleranceAgainst(asked, shown.decimals);
  return !Number.isFinite(asked.value) || !Number.isFinite(shown.value) || Math.abs(shown.value - asked.value) > tolerance + 1e-9
    ? { requested: value, landed: after.display } : null;
}

/**
 * Run a step list. deps: { set(map), read(path), describe(path), resolveTrack(token), forgetParts(),
 * add, removePlugin, newTrack, play, stop, record, locate }.
 */
export async function runSteps(list, deps) {
  if (!Array.isArray(list) || list.length === 0 || list.length > STEPS_MAX) throw new DeviceError('invalid', `steps takes a list of 1 to ${STEPS_MAX} step strings`);
  const parsed = list.map((s, i) => parseStep(s, i));
  // Plug-in names resolve against the catalog before anything runs: an unknown, ambiguous or
  // unlicensed plug-in rejects the list with nothing written.
  if (deps.resolvePlugin) {
    for (const [i, p] of parsed.entries()) {
      const name = p.verb === 'insert' ? p.plugin : p.verb === 'new-track' ? p.instrument : undefined;
      if (name === undefined) continue;
      try { await deps.resolvePlugin(name); } catch (e) { throw invalid(i, `${errorOf(e).message}; nothing in this list was run`); }
    }
  }
  // The session may have changed since the last call (another session opened, tracks renamed).
  if (deps.forgetParts) await deps.forgetParts();
  // A LUNA path may name its track the way a person says it ("Bass/mute" for luna/bass-di/mute).
  if (deps.lunaPath) {
    for (const p of parsed) {
      if (p.verb === 'set') p.values = await Promise.all(p.values.map(async ([path, v]) => [await deps.lunaPath(path), v]));
      else if (typeof p.path === 'string' && LUNA_PATH_VERBS.has(p.verb)) p.path = await deps.lunaPath(p.path);
    }
  }
  // A track named the way a person says it ("lead vocal" for Vox Lead), when it can only mean one.
  if (deps.spokenTrack) {
    for (const p of parsed) if (typeof p.track === 'string' && SPOKEN_TRACK_VERBS.has(p.verb)) p.track = await deps.spokenTrack(p.track);
  }
  const out = parsed.map((p) => ({ step: p.text, verb: p.verb, status: 'pending' }));

  // Runs of consecutive set steps become one batch, split where a path repeats.
  const groups = [];
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    const last = groups[groups.length - 1];
    if (p.verb === 'set' && last?.verb === 'set' && !p.values.some(([path]) => last.paths.has(path))) {
      last.members.push(i);
      for (const [path] of p.values) last.paths.add(path);
      continue;
    }
    if (p.verb === 'set') {
      const paths = new Set();
      for (const [path] of p.values) {
        if (paths.has(path)) throw invalid(i, `${path} appears twice`);
        paths.add(path);
      }
      groups.push({ verb: 'set', members: [i], paths });
    } else groups.push({ verb: p.verb, members: [i] });
  }

  let stopped = false;
  for (const g of groups) {
    if (stopped) { for (const i of g.members) out[i].status = 'skipped'; continue; }
    if (g.verb === 'set') stopped = !(await runSetGroup(g, parsed, out, deps));
    else stopped = !(await runOne(parsed[g.members[0]], out[g.members[0]], deps));
  }

  const counts = {};
  for (const s of out) counts[s.status] = (counts[s.status] || 0) + 1;
  const done = (counts.applied || 0) + (counts.already || 0) + (counts.read || 0);
  const complete = done === out.length;
  const status = complete ? 'applied' : done || counts.partial ? 'partial' : 'failed';
  const summary = Object.entries(counts).map(([k, n]) => `${n} ${k.replace('_', ' ')}`).join(', ');
  const after = await tracksAfter(parsed, out, deps);
  // Presentation only: retain raw values for the independent readback comparison above.
  for (const step of out) for (const control of step.controls || []) {
    for (const field of ['before', 'after', 'now', 'landed']) {
      if (field in control) control[field] = switchDisplay(control.path, control[field]);
    }
  }
  // `say` leads: the plain account of what changed, for the agent to give the musician as its reply.
  const say = sayLine(out, deps.trackLabels ? await deps.trackLabels() : undefined);
  return { ...(say ? { say } : {}), status, complete, summary, steps: out, ...(after ?? {}) };
}

// Steps that change what a track is or carries. After a list with any of these, the agent wants
// to know what each touched track looks like now, without a second call to find out.
const TRACK_SHAPE = new Set(['insert', 'remove', 'replace', 'new-track', 'duplicate', 'rename', 'preset', 'next-preset',
  'previous-preset', 'bypass', 'route', 'send', 'unsend', 'new-bus']);
const TRACK_LEVELS = ['volume', 'gain', 'pan', 'left-pan', 'right-pan', 'preamp-gain'];
const TRACK_FLAGS = { mute: 'muted', solo: 'solo', 'record-arm': 'armed' };
const isOn = (c) => Boolean(c && (c.on === true || /^(true|on)$/i.test(String(c.display))));
const switchDisplay = (path, value) => /^luna\/[^/]+\/(mute|solo|record-arm|input-monitor|send-\d+-mute)$/i.test(path)
  && /^(true|false|on|off)$/i.test(String(value)) ? (/^(true|on)$/i.test(String(value)) ? 'On' : 'Off') : value;

/** Insertion already read these controls for verification; projection adds no engine work. */
const INSERT_CONTROLS_BYTES = 8 * 1024;
function compactInsertion(receipt) {
  const result = {};
  for (const key of ['status', 'trackUid', 'trackName', 'bus', 'busUid', 'slotId', 'pluginId', 'pluginName', 'instanceId', 'presetUid', 'presetName', 'enginePath', 'verification', 'controlValueScales', 'normalizedRange']) {
    if (receipt[key] !== undefined) result[key] = receipt[key];
  }
  if (!Array.isArray(receipt.controls)) return result;
  const output = (c) => /^(output|output[-_ ](?:gain|level|volume)|master[-_ ]output)$/i.test(String(c.id))
    || /^(output|output (gain|level|volume)|master output)$/i.test(String(c.name));
  const ordered = [...receipt.controls.filter(output), ...receipt.controls.filter((c) => !output(c))];
  result.controls = [];
  let bytes = 2; // the JSON array brackets; retain complete controls, including every available label
  for (const c of ordered) {
    const control = { id: c.id, display: c.display,
      ...(Number.isFinite(c.normalized) ? { normalized: c.normalized } : {}),
      ...(c.labels?.length ? { labels: c.labels } : {}),
    };
    const size = Buffer.byteLength(JSON.stringify(control), 'utf8') + (result.controls.length ? 1 : 0);
    if (bytes + size > INSERT_CONTROLS_BYTES) break;
    result.controls.push(control); bytes += size;
  }
  result.controlCount = receipt.controls.length;
  result.controlsOmitted = receipt.controls.length - result.controls.length;
  if (result.controlsOmitted) {
    // SDK discovery has its own stable ordering. Start its first full page rather than claiming
    // the preview's length is an offset into that different ordering; subsequent pages use nextOffset.
    result.continuation = {
      source: 'return await context.describe(await context.effect(args.track, args.slot), { offset: args.offset, limit: 16 });',
      args: { track: receipt.trackName ?? receipt.bus ?? receipt.trackUid ?? receipt.busUid, slot: receipt.slotId, offset: 0 },
      devices: ['luna'], placement: 'connector', why: 'read controls omitted from insertion receipt',
    };
    result.details = 'Full controls: pass continuation to studio_run, then use its nextOffset or add a filter for needed controls. The first full page may repeat this preview.';
  }
  return result;
}

/**
 * One fresh read of every LUNA track or bus the list changed structurally: its path, name, type,
 * levels, flags and the plug-ins it carries now (by path and name, no parameters). Read after all
 * steps, independently of their receipts, so a compound set-up returns its verified end state.
 * Control-only lists carry their own per-control readback and get nothing extra.
 */
async function tracksAfter(parsed, out, deps) {
  const touched = new Set();
  const key = (v) => String(v).trim().toLowerCase().replace(/^luna\//, '');
  const note = (v) => { if (typeof v === 'string' && v.trim()) touched.add(key(v)); };
  for (const [i, s] of out.entries()) {
    if (!['applied', 'already'].includes(s.status) || !TRACK_SHAPE.has(s.verb)) continue;
    const p = parsed[i]; const r = s.result && typeof s.result === 'object' ? s.result : {};
    // A successful operation supplies the canonical channel name. Track the resolved identity,
    // not both it and an alias such as "master", which would falsely appear missing afterward.
    const resolvedTrack = r.trackName ?? r.track ?? r.channel ?? (p.track ? r.bus : undefined);
    for (const v of [resolvedTrack ?? p.track, p.name, p.bus, r.trackName, r.track, r.name, r.channel, r.bus]) note(v);
    for (const t of Array.isArray(r.tracks) ? r.tracks : []) note(t?.name);
  }
  if (!touched.size || typeof deps.describe !== 'function') return undefined;
  try {
    const device = await deps.describe('luna');
    if (!Array.isArray(device?.parts)) return undefined;
    const parts = device.parts.filter((p) => [p.name, p.path, p.id].some((v) => v !== undefined && touched.has(key(v))));
    const tracks = await Promise.all(parts.map(async (p) => {
      let part;
      try { part = await deps.describe(p.path); } catch (e) { return { path: p.path, name: p.name, unreadable: errorOf(e).message }; }
      // Reuse this independent read to give each compact insertion receipt its exact public path.
      for (const step of out) {
        const receipt = step.verb === 'insert' ? step.result : step.verb === 'new-track' ? step.result?.instrument : null;
        if (!receipt?.enginePath) continue;
        const effect = (part.effects || []).find((e) => `${part.enginePath}/effects/${e.slot}` === receipt.enginePath && e.plugin === receipt.pluginId);
        if (effect) { receipt.path = effect.path; receipt.read = `read ${effect.path}`; }
      }
      const controls = new Map((part.controls || []).map((c) => [c.path.split('/').pop(), c]));
      const type = part.state?.track_type ?? (part.state?.bus_type === 'master' ? 'master' : part.state?.bus_type ? `${part.state.bus_type} bus` : undefined);
      const track = { path: part.path, name: part.name, ...(type ? { type } : {}) };
      for (const id of TRACK_LEVELS) if (controls.has(id)) track[id] = controls.get(id).display;
      for (const [id, word] of Object.entries(TRACK_FLAGS)) if (controls.has(id)) track[word] = isOn(controls.get(id));
      track.inserts = (part.effects || []).map(effectSummary);
      return track;
    }));
    const found = new Set(parts.flatMap((p) => [p.name, p.path, p.id].filter((v) => v !== undefined).map(key)));
    const missing = [...touched].filter((t) => !found.has(t));
    return { tracks, tracksVerification: 'independent_readback', ...(missing.length ? { tracksNotFound: missing } : {}) };
  } catch (e) {
    return { tracksError: errorOf(e).message };
  }
}

const PLUGIN_CONTROL = /^luna\/[^/]+\/[^/]+\/[^/]+$/i;

/**
 * A whole number on a plug-in knob asks to the precision the knob shows: "3" on a knob showing
 * "3.50" becomes "3.00". Without this, control.js accepts anything within half a unit and "3"
 * lands on 3.5. Knobs with option lists keep the value as written.
 */
async function knobPrecision(path, value, deps) {
  if (!PLUGIN_CONTROL.test(path) || typeof value !== 'string' || !deps.read) return value;
  const m = /^\s*([+-]?\d+)\s*([a-z%]*)\s*$/i.exec(value);
  if (!m) return value;
  let now;
  try { now = await deps.read(path); } catch { return value; }
  if (!now || now.options) return value;
  const shown = String(now.display ?? '');
  // A unit the knob doesn't show is left as written, so control.js refuses it in the agent's words.
  if (m[2] && !shown.toLowerCase().includes(m[2].toLowerCase())) return value;
  const d = /[+-]?\d+\.(\d+)/.exec(shown);
  return d ? `${Number(m[1]).toFixed(d[1].length)}${m[2] ? ` ${m[2]}` : ''}` : value;
}

/** For a control path that doesn't exist: the controls that do, where the path's parent is real. */
async function controlsHint(path, deps) {
  const parent = path.split('/').slice(0, -1).join('/');
  try {
    const node = await deps.describe(parent);
    const names = (node.controls || []).map((c) => c.path.split('/').pop());
    const effects = (node.effects || []).map((e) => e.path);
    const bits = [];
    if (names.length) bits.push(`controls on ${parent}: ${names.slice(0, 40).join(', ')}${names.length > 40 ? ', …' : ''}`);
    if (effects.length) bits.push(`plug-ins: ${effects.join(', ')}`);
    return bits.join('; ');
  } catch { return ''; }
}

async function runSetGroup(g, parsed, out, deps) {
  for (const i of g.members) {
    parsed[i].asked = parsed[i].values.map(([, value]) => value);
    parsed[i].values = await Promise.all(parsed[i].values.map(async ([path, value]) => [path, await knobPrecision(path, value, deps)]));
  }
  const map = Object.fromEntries(g.members.flatMap((i) => parsed[i].values));
  // studio.set takes up to 64 paths at once; a longer run of sets (every fader in a 26-track
  // session) goes out in chunks, each its own undo entry, and is reported as one batch.
  const entries = Object.entries(map);
  let result;
  try {
    if (entries.length <= SET_CHUNK) result = await deps.set(map);
    else {
      result = { complete: true, changes: [], failed: [] };
      for (let at = 0; at < entries.length; at += SET_CHUNK) {
        const part = await deps.set(Object.fromEntries(entries.slice(at, at + SET_CHUNK)));
        result.complete = result.complete && part.complete;
        const offset = result.changes.length;
        result.changes.push(...part.changes);
        result.failed.push(...part.failed.map((f) => ({ ...f, ...(f.changeIndex === undefined ? {} : { changeIndex: f.changeIndex + offset }) })));
      }
      result.chunks = Math.ceil(entries.length / SET_CHUNK);
    }
  } catch (e) {
    const error = await withNames(errorOf(e), deps);
    for (const i of g.members) Object.assign(out[i], { status: 'failed', error });
    return false;
  }
  // studio.set keeps request order. A failed target can also retain a receipt, referenced by
  // changeIndex; consume it before matching the next request. Paths may use aliases.
  const key = (p) => p.split('/').map((x) => x.trim()).filter(Boolean).join('/').toLowerCase();
  const failures = new Map(result.failed.map((f) => [key(f.path), f]));
  for (const f of result.failed) {
    if (f.error?.code !== 'not_found') continue;
    const hint = await controlsHint(f.path, deps);
    if (hint) failures.set(key(f.path), { ...f, error: { ...f.error, message: `${f.error.message}; ${hint}` } });
    else failures.set(key(f.path), { ...f, error: await withNames(f.error, deps) });
  }
  const byRequest = new Map();
  let next = 0;
  for (const path of Object.keys(map)) {
    const failed = failures.get(key(path));
    if (failed?.changeIndex !== undefined) {
      byRequest.set(path, { failed, change: result.changes[failed.changeIndex] });
      next++;
    } else byRequest.set(path, failed ? { failed } : { change: result.changes[next++] });
  }
  // Read every written control again, after the whole batch, independently of the write's own readback.
  const reread = new Map();
  await Promise.all(result.changes.map(async (c) => {
    try { reread.set(c.path, await deps.read(c.path)); } catch (e) { reread.set(c.path, { error: errorOf(e) }); }
  }));
  let ok = true;
  const ranges = new Map();
  for (const i of g.members) {
    const s = out[i];
    s.controls = parsed[i].values.map(([path, value], n) => {
      const asked = parsed[i].asked[n];
      const { failed, change } = byRequest.get(path);
      if (failed) return { path: change?.path ?? path, status: 'failed', error: failed.error,
        ...(change ? { before: change.before?.display ?? null, after: change.after?.display ?? null } : {}),
        ...(failed.requested === undefined ? {} : { requested: asked, landed: failed.landed }) };
      if (!change) return { path, status: 'failed', error: { code: 'unverified', message: 'no result for this control' } };
      const now = reread.get(change.path);
      const before = change.before?.display ?? null;
      const after = change.after?.display ?? null;
      if (change.overridden) return { path: change.path, status: 'failed', before, after, requested: asked, landed: after, error: { code: 'not_reached', message: change.note || `${change.path} did not move` } };
      if (!now || now.error) return { path: change.path, status: 'failed', before, after, error: now?.error || { code: 'unverified', message: 'could not read the control back' } };
      if (now.normalized !== change.after?.normalized || now.display !== after) {
        return { path: change.path, status: 'did_not_hold', before, after, now: now.display, error: { code: 'did_not_hold', message: `${change.path} read ${JSON.stringify(after)} after the write but ${JSON.stringify(now.display)} after the batch; something else changed it` } };
      }
      const missed = change.reached === false || unmetTarget(value, change.after);
      if (missed) return { path: change.path, status: 'failed', before, after, requested: asked, landed: after,
        error: { code: 'not_reached', message: `requested ${JSON.stringify(asked)}, but the control shows ${JSON.stringify(after)}` } };
      return { path: change.path, status: change.unchanged || before === after ? 'already' : 'applied', before, after };
    });
    // Keep explicit intent and normalized readback beside the display
    // fields, and use the independent end-of-batch observation when one was obtained.
    s.controls = s.controls.map((control, n) => {
      const { change, failed } = byRequest.get(parsed[i].values[n][0]);
      const targetKind = change?.targetKind ?? failed?.targetKind;
      if (!targetKind) return control;
      const now = change && reread.get(change.path);
      const observed = now && !now.error ? { normalized: now.normalized ?? null, display: now.display ?? null } : change?.observed;
      return { ...control, requested: parsed[i].asked[n], targetKind,
        ...(observed ? { observed } : {}), reached: ['applied', 'already'].includes(control.status),
        ...(change?.normalizedAcceptance !== undefined ? { normalizedAcceptance: change.normalizedAcceptance } : {}),
        ...(change?.mapping !== undefined ? { mapping: change.mapping } : {}),
        ...(change?.writes !== undefined ? { writes: change.writes } : {}) };
    });
    // Include range context for an unmet target, without claiming a nearest available value.
    for (const c of s.controls.filter((x) => x.error?.code === 'not_reached' && deps.range)) {
      if (!ranges.has(c.path)) ranges.set(c.path, await deps.range(c.path).then((r) => r?.range ?? null, () => null));
      const r = ranges.get(c.path);
      if (r) c.range = `${r.min} to ${r.max}`;
    }
    const statuses = s.controls.map((c) => c.status);
    if (statuses.some((x) => x === 'failed' || x === 'did_not_hold')) {
      s.status = statuses.some((x) => x === 'applied' || x === 'already') ? 'partial' : statuses.includes('did_not_hold') ? 'did_not_hold' : 'failed';
      ok = false;
    }
    else s.status = statuses.every((x) => x === 'already') ? 'already' : 'applied';
  }
  return ok;
}

/**
 * A read as an agent needs it: a control's value; a plug-in's controls as "name value", with each
 * continuous control's range and each switch's options; anything else as described.
 */
async function compact(node, deps) {
  if (node.kind === 'control') {
    const range = Object.hasOwn(node, 'range') ? node.range : (deps.range ? await deps.range(node.path).then((x) => x?.range ?? null, () => null) : null);
    return { path: node.path, display: switchDisplay(node.path, node.display), normalized: node.normalized,
      ...(Number.isFinite(node.normalized) && node.normalized >= 0 && node.normalized <= 1 ? { normalizedRange: [0, 1] } : {}),
      range, ...(node.options ? { options: node.options } : {}) };
  }
  if (node.kind !== 'effect') return node;
  // A level meter is left out; a switch called "meter" (the 1176's OFF/+4/+8/GR) is a real control.
  const controls = await Promise.all((node.controls || []).filter((c) => !(/\/meter$/.test(c.path) && !c.options)).map(async (c) => {
    const name = c.path.split('/').pop();
    const shown = String(c.display ?? '').trim();
    const options = controlOptionsSummary(c);
    if (options) return `${name} ${shown} (${options})`;
    const r = Object.hasOwn(c, 'range') ? c.range : deps.range ? await deps.range(c.path).then((x) => x?.range ?? null, () => null) : null;
    return `${name} ${shown}${r ? ` (${r.min} to ${r.max})` : ' (display range unavailable)'}${Number.isFinite(c.normalized) ? ` [normalized ${c.normalized}]` : ''}`;
  }));
  return { path: node.path, plugin: node.name, normalizedRange: [0, 1], controls };
}

/** Record a helper receipt on the step; structural changes forget the cached track list. */
async function done(s, r, forget) {
  Object.assign(s, { status: r.status, result: r });
  if (forget) await forget.forgetParts();
  return !['failed', 'partial', 'did_not_hold'].includes(r.status);
}

async function runOne(p, s, deps) {
  try {
    switch (p.verb) {
      case 'read': {
        const node = await deps.describe(p.path, { range: true });
        Object.assign(s, { status: 'read', result: await compact(node, deps) });
        return true;
      }
      case 'insert': {
        if (!p.slot && await deps.isBus(p.track)) {
          return done(s, compactInsertion(await deps.insertOnBus(p.track, await deps.resolvePlugin(p.plugin))));
        }
        const track = await deps.resolveTrack(p.track);
        const handle = await deps.add(track, p.plugin, p.slot ? { slot: p.slot } : {});
        const r = handle.toJSON ? handle.toJSON() : handle;
        Object.assign(s, { status: r.status === 'existing' ? 'already' : 'applied', result: compactInsertion(r) });
        return true;
      }
      case 'remove': {
        const r = await deps.removePlugin(await deps.resolveTrack(p.track), p.plugin);
        Object.assign(s, { status: 'applied', result: r });
        return true;
      }
      case 'new-track': {
        // LUNA's default for a new track is mono; nearly every instrument runs stereo and a mono
        // track refuses it (audio_unit_channel_format_mismatch). Instrument tracks default to stereo.
        const format = p.format ?? (p.instrument ? 'stereo' : undefined);
        const r = await deps.newTrack(p.name, { ...(p.type ? { type: p.type } : {}), ...(format ? { stemFormat: format } : {}) });
        await deps.forgetParts();
        s.result = r;
        if (p.instrument) {
          try {
            const h = await deps.add(r.uid, p.instrument, { slot: 'instrument' });
            s.result = { ...r, instrument: compactInsertion(h.toJSON ? h.toJSON() : h) };
          } catch (e) {
            const err = errorOf(e);
            const other = (r.stemFormat ?? format) === 'mono' ? 'stereo' : 'mono';
            const hint = /channel_format_mismatch/.test(err.message) && !/Delete it/.test(err.message)
              ? ` The track is ${r.stemFormat ?? format ?? 'of unknown format'} and ${p.instrument} does not run in that channel format. Delete it (delete-track ${JSON.stringify(r.name)} confirmed) and create it ${other}: new-track ${JSON.stringify(r.name)} instrument ${other} ${JSON.stringify(p.instrument)}.`
              : '';
            Object.assign(s, { status: 'failed', error: { ...err, message: `track ${JSON.stringify(r.name)} was created, but the instrument was not loaded: ${err.message}${hint}` } });
            return false;
          }
        }
        s.status = 'applied';
        return true;
      }
      case 'locate': {
        const at = p.marker === undefined ? p.bar : { tick: (await deps.markerTick(p.marker)).tick };
        const r = await deps.locate(at);
        Object.assign(s, { status: r.status, result: p.marker === undefined ? r : { ...r, marker: p.marker } });
        return true;
      }
      case 'new-bus': return done(s, await deps.newBus(p.name, p.format), deps);
      case 'route': return done(s, await deps.route(p.track, p.bus, { also: p.also === true }));
      case 'send': return done(s, await deps.send(p.track, p.bus, p.level));
      case 'loop': return done(s, p.off ? await deps.loopOff() : await deps.loop(p.from, p.to));
      case 'tempo': return done(s, await deps.tempo(p.bpm, p.bar));
      case 'key': return done(s, await deps.key(p.key));
      case 'time-signature': return done(s, await deps.timeSignature(p.numerator, p.denominator, p.bar));
      case 'marker': return done(s, await deps.marker(p.name, p.bar));
      case 'rename': return done(s, await deps.rename(p.track, p.name), deps);
      case 'duplicate': return done(s, await deps.duplicate(p.track, p.name, p.content), deps);
      case 'automate': return done(s, await deps.automate(p.path, p.points));
      case 'bypass': {
        const handle = p.path ? await pluginAtPath(p.path, deps) : await deps.plugin(await deps.resolveTrack(p.track), p.plugin);
        return done(s, await deps.bypass(handle.toJSON ? handle.toJSON() : handle, p.bypassed));
      }
      default: {
        const def = EXTRA.get(p.verb);
        if (def) return done(s, await def.run(p, deps), def.structural ? deps : undefined);
        // play, stop, record
        const r = await deps[p.verb]();
        Object.assign(s, { status: r.status, result: r });
        return true;
      }
    }
  } catch (e) {
    Object.assign(s, { status: 'failed', error: await withNames(errorOf(e), deps) });
    return false;
  }
}

/**
 * An unknown track is answered with the session's track and bus names, so the next call can be the
 * corrected step and not a Track Sheet read.
 */
async function withNames(error, deps) {
  if (!deps.trackNames || !/unknown_track|unknown_channel|No track or bus (matches|is named)|\bno device "/.test(`${error.code} ${error.message}`) || /tracks: |fits \d+ tracks/.test(error.message)) return error;
  // A name that fits several tracks is said so, with only those tracks: the agent then acts on all
  // of them when the musician spoke in the plural, and asks which when they spoke of one.
  const asked = /"([^"]+)"/.exec(error.message)?.[1]?.replace(/^luna\//, '');
  const several = asked && deps.trackCandidates ? await deps.trackCandidates(asked) : [];
  if (several.length > 1) {
    return { ...error, code: 'ambiguous_track', candidates: several,
      message: `"${asked}" fits ${several.length} tracks: ${several.join(', ')}. Nothing was changed. If the user meant all of them (a plural, "all", "both"), send the step once for each; if they meant one, ask which` };
  }
  const names = await deps.trackNames();
  return names ? { ...error, message: `${error.message}; ${names}. Use one of these names or its Track Sheet path` } : error;
}
