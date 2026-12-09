// Edit steps for studio.steps (src/script/steps.js): clips, MIDI notes, markers, colour, comments,
// chords and track deletion. Each verb registers its grammar and its runner here, and every write
// is read back from the engine before it is reported applied, like src/script/luna/session-steps.js.
//
//   write-notes Rhodes {Bb3 D4 F4} at bar 1 for 2 bars; {G3 Bb3 D4} at bar 3 for 2 bars vel 90
//   read-notes Rhodes                       the track's MIDI clips and notes, nothing written
//   split Rhodes at bar 5                   the clip under that position, in two
//   move-clip Rhodes [at bar 1] to bar 9    trim-clip Rhodes [at bar 1] from bar 2 to bar 7
//   fade Rhodes [at bar 1] in 1 beat        fade Drums out 2 bars    (audio clips only)
//   mute-clip Rhodes [at bar 1] [on|off]    clip-gain Drums [at bar 1] -3 dB
//   duplicate-clip Rhodes [at bar 1]        delete-clip Rhodes at bar 9 confirmed
//   clear-notes Drums [from bar 1 to bar 9]   (then write-notes for the new part; notes are
//                                           loaded first, so nothing lands on top of the old ones)
//   rename-marker Verse "Verse 1"           move-marker Verse to bar 6     delete-marker Bridge confirmed
//   color "Synth Pad" purple                comment "Vox Lead" "double this later"
//   chord Bb at bar 1, Gm at bar 3          (added to the chord track; existing chords stay)   clear-chords confirmed
//   crossfade Drums at bar 5 1 beat          slip-clip Drums [at bar 1] by -10 ms     (audio clips)
//   velocity Rhodes [at bar 1] 90 | 120%     transpose Rhodes [at bar 1] -12         (MIDI clips)
//   read-automation luna/vox-lead/pan [from bar 9 to bar 17]    the lane's breakpoints as LUNA shows them
//   clear-automation luna/main-output/volume [from bar 25 to bar 29]   (volume, pan, left-pan/right-pan,
//                                           send-N-volume, send-N-pan or a plug-in control, as for automate)
//   delete-track "Tom 9" confirmed
//
// Positions are `bar N`, `N|B` (bar|beat) or a bare bar number. Lengths are `N bars` or `N beats`
// (a beat is a quarter note). Pitches are note names with an octave (C4 is 60) or MIDI numbers.
// Destructive verbs (delete-*) need the word `confirmed` at the end: the agent asks the musician
// first. Without it the whole list is refused before anything runs.

import { Luna } from '../../sdk.js';
import { ActionError, requireCondition } from './errors.js';
import { registerSteps } from '../steps.js';
import { findTrack, findChannel } from './session-steps.js';
import { laneTarget, lanePath, LANE_PATHS } from './automation-lanes.js';

const folded = (v) => String(v ?? '').trim().toLocaleLowerCase('en-US');
const READ_AUTOMATION_MAX = 200;
const PLUGIN_LANES_MAX = 64;

// ---- grammar helpers ------------------------------------------------------------------------------

/** "bar 5", "5|3", "5|1.5" (the "and" of beat 1), "5|2.75", "5" → { bar, beat }; beats may be fractional. */
export function parsePosition(tokens) {
  const t = tokens.filter((x) => folded(x) !== 'bar');
  if (t.length !== 1) return null;
  const m = /^(\d+)(?:\|(\d+(?:\.\d+)?|\d+\/\d+))?$/.exec(t[0]);
  if (!m) return null;
  const bar = Number(m[1]); const beat = m[2] === undefined ? 1 : fraction(m[2]);
  return bar >= 1 && beat >= 1 ? { bar, beat } : null;
}
/** "0.5", "1/2", "3" → a number. */
const fraction = (text) => { const f = /^(\d+)\/(\d+)$/.exec(text); return f ? Number(f[1]) / Number(f[2]) : Number(text); };
/** Note-value units, in beats (a beat is a quarter note): whole, half, quarter, 8th … 64th, their
 * triplets (8t, 8th-triplet) and dotted forms (dotted-8th, 8th.). */
const NOTE_UNITS = { whole: 4, half: 2, quarter: 1, '4th': 1, '8th': 0.5, eighth: 0.5, '16th': 0.25, sixteenth: 0.25, '32nd': 0.125, 'thirty-second': 0.125, '64th': 0.0625, 'sixty-fourth': 0.0625 };
function noteUnitBeats(word) {
  let w = word.replace(/s$/, '').replace(/^(\d+)(st|nd|rd|th)s?$/, '$1$2');
  let factor = 1;
  if (/^dotted-/.test(w)) { factor = 1.5; w = w.replace(/^dotted-/, ''); }
  else if (/\.$/.test(w)) { factor = 1.5; w = w.slice(0, -1); }
  if (/-triplets?$/.test(w)) { factor = 2 / 3; w = w.replace(/-triplets?$/, ''); }
  else if (/^\d+t$/.test(w)) { factor = 2 / 3; w = `${w.slice(0, -1)}${w.slice(0, -1) === '4' ? 'th' : /2$/.test(w.slice(0, -1)) ? 'nd' : 'th'}`; }
  if (/^\d+$/.test(w)) w = `${w}${w === '32' ? 'nd' : 'th'}`;
  const beats = NOTE_UNITS[w];
  return beats === undefined ? null : beats * factor;
}
/** "2 bars", "1 beat", "1/2 beat", "0.25 beats", "1 8th", "3 16ths", "1 32nd", "1 8t" (triplet), "1 dotted-8th" → { n, unit } in bars or beats. */
export function parseLength(tokens) {
  if (tokens.length !== 2) return null;
  const n = fraction(tokens[0]); const unit = folded(tokens[1]);
  if (!(n > 0)) return null;
  if (/^(bars?|beats?)$/.test(unit)) return { n, unit: unit.startsWith('bar') ? 'bars' : 'beats' };
  const beats = noteUnitBeats(unit);
  return beats === null ? null : { n: n * beats, unit: 'beats' };
}
const NOTE = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
/** "Bb3" → 58, "C4" → 60, "61" → 61. */
export function parsePitch(text) {
  if (/^\d+$/.test(text)) { const n = Number(text); return n <= 127 ? n : null; }
  const m = /^([a-gA-G])(#|b|♯|♭)?(-?\d)$/.exec(text.trim());
  if (!m) return null;
  const acc = !m[2] ? 0 : /#|♯/.test(m[2]) ? 1 : -1;
  const n = (Number(m[3]) + 1) * 12 + NOTE[m[1].toLowerCase()] + acc;
  return n >= 0 && n <= 127 ? n : null;
}
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
export const pitchName = (n) => `${NAMES[n % 12]}${Math.floor(n / 12) - 1}`;
const fmt = (p) => (p.beat === 1 ? `bar ${p.bar}` : `${p.bar}|${Number.isInteger(p.beat) ? p.beat : Math.round(p.beat * 1000) / 1000}`);

/** Split tokens at a keyword (case-insensitive), once. */
const splitAt = (tokens, word) => {
  const i = tokens.findIndex((x) => folded(x) === word);
  return i < 0 ? null : [tokens.slice(0, i), tokens.slice(i + 1)];
};
/** "<track> [at <pos>] <rest…>": a clip target. */
function clipTarget(args, invalid, usage) {
  if (!args.length) throw invalid(usage);
  const [track, ...more] = args;
  let at = null; let rest = more;
  if (folded(more[0]) === 'at') {
    const take = more[1] && /^\d+$/.test(more[1]) === false && folded(more[1]) === 'bar' ? 3 : 2;
    at = parsePosition(more.slice(1, take));
    if (!at) throw invalid(`can't read the clip position in "${more.slice(0, take).join(' ')}"; ${usage}`);
    rest = more.slice(take);
  }
  return { track, at, rest };
}
const confirmed = (args, invalid, verb) => {
  if (folded(args[args.length - 1]) !== 'confirmed') throw invalid(`${verb} is destructive; ask the musician, then end the step with "confirmed"`);
  return args.slice(0, -1);
};

/** "<lane path> [from <position> to <position>]": an automation lane and an optional range. */
function laneRange(args, invalid, usage, { channel = false } = {}) {
  const path = args[0];
  // read-automation also takes a whole track or bus (luna/vox-lead, "Vox Lead"): every lane on it.
  const whole = channel && path && !lanePath(path) && /^(?:luna\/)?[^/]+$/i.test(path);
  if (!path || (!whole && !lanePath(path))) throw invalid(path && path.includes('/') ? `${JSON.stringify(path)} is not an automation lane; ${usage}` : usage);
  let range = null;
  if (args.length > 1) {
    const f = splitAt(args.slice(1), 'from'); if (!f || f[0].length) throw invalid(usage);
    const t = splitAt(f[1], 'to'); if (!t) throw invalid(usage);
    const from = parsePosition(t[0]); const to = parsePosition(t[1]); if (!from || !to) throw invalid(usage);
    range = { from, to };
  }
  return { path, range, ...(whole ? { channel: true } : {}) };
}

// ---- the verbs' grammar -------------------------------------------------------------------------

const GRAMMAR = {
  'write-notes': {
    usage: 'write-notes takes a track and note groups, e.g. write-notes Rhodes {Bb3 D4 F4} at bar 1 for 2 bars; {G3 Bb3 D4} at bar 3 for 2 bars vel 90. Positions are bar or bar|beat with fractional beats (1|1.5 is the "and" of beat 1, 1|1.125 a 32nd later); lengths in bars, beats or note values: whole, half, quarter, 8th, 16th, 32nd, 64th, triplets (8t, 8th-triplet) and dotted (dotted-8th), e.g. for 1/2 beat, for 1 8th, for 1 16t',
    parse({ args, rest, invalid, unquote }) {
      const track = args[0];
      if (!track) throw invalid(this.usage);
      const body = rest.trim().slice(rest.trim().indexOf(track) + track.length).replace(/^["']/, '');
      const groups = body.split(';').map((g) => g.trim()).filter(Boolean).map((g) => {
        const m = /^(\{[^}]*\}|\S+)\s+at\s+(.+?)\s+for\s+(\d+(?:\.\d+)?|\d+\/\d+)\s+([a-z0-9.-]+)(?:\s+vel\s+(\d+))?$/i.exec(g);
        if (!m) throw invalid(`can't read the note group "${g}"; ${this.usage}`);
        const pitches = m[1].replace(/^\{|\}$/g, '').split(/[\s,]+/).filter(Boolean).map((p) => { const n = parsePitch(p); if (n === null) throw invalid(`"${p}" is not a note (C4, Bb3, F#2 or a MIDI number 0-127)`); return n; });
        const at = parsePosition(m[2].split(/\s+/)); if (!at) throw invalid(`can't read the position "${m[2]}"`);
        const length = parseLength([m[3], m[4]]);
        if (!length) throw invalid(`can't read the length "${m[3]} ${m[4]}" in "${g}"; lengths are bars, beats or note values (whole, half, quarter, 8th, 16th, 32nd, 64th, 8t for a triplet, dotted-8th)`);
        const velocity = m[5] === undefined ? 100 : Number(m[5]);
        if (velocity < 1 || velocity > 127) throw invalid('vel takes 1 to 127');
        return { pitches, at, length, velocity };
      });
      if (!groups.length) throw invalid(this.usage);
      return { track: unquote(track), groups };
    },
  },
  'read-notes': { usage: 'read-notes takes a track, e.g. read-notes Rhodes', parse({ args, invalid }) { if (args.length !== 1) throw invalid(this.usage); return { track: args[0] }; } },
  'clear-notes': {
    usage: 'clear-notes takes a track, optionally at <position> or from <position> to <position>, e.g. clear-notes Drums from bar 1 to bar 9',
    parse({ args, invalid }) {
      // Accept the former suffix for existing callers; ordinary MIDI replacement needs no extra token.
      const target = args.length > 1 && folded(args.at(-1)) === 'confirmed' ? args.slice(0, -1) : args;
      const { track, at, rest } = clipTarget(target, invalid, this.usage);
      let range = null;
      if (rest.length) {
        const f = splitAt(rest, 'from'); if (!f || f[0].length) throw invalid(this.usage);
        const t = splitAt(f[1], 'to'); if (!t) throw invalid(this.usage);
        const from = parsePosition(t[0]); const to = parsePosition(t[1]); if (!from || !to) throw invalid(this.usage);
        range = { from, to };
      }
      return { track, at, range };
    },
  },
  split: {
    usage: 'split takes a track and a position, e.g. split Rhodes at bar 5',
    parse({ args, invalid }) {
      const s = splitAt(args, 'at'); if (!s || s[0].length !== 1) throw invalid(this.usage);
      const at = parsePosition(s[1]); if (!at) throw invalid(this.usage);
      return { track: s[0][0], at };
    },
  },
  'move-clip': {
    usage: 'move-clip takes a track, optionally at <position>, and to <position>, e.g. move-clip Rhodes at bar 1 to bar 9',
    parse({ args, invalid }) {
      const { track, at, rest } = clipTarget(args, invalid, this.usage);
      const s = splitAt(rest, 'to'); if (!s || s[0].length) throw invalid(this.usage);
      const to = parsePosition(s[1]); if (!to) throw invalid(this.usage);
      return { track, at, to };
    },
  },
  'trim-clip': {
    usage: 'trim-clip takes a track, optionally at <position>, then from <position> to <position>, e.g. trim-clip Rhodes from bar 2 to bar 7',
    parse({ args, invalid }) {
      const { track, at, rest } = clipTarget(args, invalid, this.usage);
      const f = splitAt(rest, 'from'); if (!f || f[0].length) throw invalid(this.usage);
      const t = splitAt(f[1], 'to'); if (!t) throw invalid(this.usage);
      const from = parsePosition(t[0]); const to = parsePosition(t[1]);
      if (!from || !to) throw invalid(this.usage);
      return { track, at, from, to };
    },
  },
  fade: {
    usage: 'fade takes a track, optionally at <position>, in|out and a length, e.g. fade Drums out 2 bars',
    parse({ args, invalid }) {
      const { track, at, rest } = clipTarget(args, invalid, this.usage);
      const dir = folded(rest[0]); if (dir !== 'in' && dir !== 'out') throw invalid(this.usage);
      const length = parseLength(rest.slice(1)); if (!length) throw invalid(this.usage);
      return { track, at, direction: dir, length };
    },
  },
  'mute-clip': {
    usage: 'mute-clip takes a track, optionally at <position>, and on|off, e.g. mute-clip Rhodes at bar 1 on',
    parse({ args, invalid }) {
      const { track, at, rest } = clipTarget(args, invalid, this.usage);
      const flag = rest.length ? folded(rest[0]) : 'on';
      if (rest.length > 1 || (flag !== 'on' && flag !== 'off')) throw invalid(this.usage);
      return { track, at, muted: flag === 'on' };
    },
  },
  'clip-gain': {
    usage: 'clip-gain takes a track, optionally at <position>, and a level in dB, e.g. clip-gain Drums at bar 1 -3 dB',
    parse({ args, invalid }) {
      const { track, at, rest } = clipTarget(args, invalid, this.usage);
      const m = /^([+-]?\d+(?:\.\d+)?)$/.exec(rest.filter((x) => folded(x) !== 'db').join(''));
      if (!m) throw invalid(this.usage);
      return { track, at, dB: Number(m[1]) };
    },
  },
  'duplicate-clip': { usage: 'duplicate-clip takes a track, optionally at <position>', parse({ args, invalid }) { const { track, at, rest } = clipTarget(args, invalid, this.usage); if (rest.length) throw invalid(this.usage); return { track, at }; } },
  'delete-clip': { usage: 'delete-clip takes a track, at <position>, and confirmed, e.g. delete-clip Rhodes at bar 9 confirmed', parse({ args, invalid }) { const { track, at, rest } = clipTarget(confirmed(args, invalid, 'delete-clip'), invalid, this.usage); if (rest.length) throw invalid(this.usage); return { track, at }; } },
  'rename-marker': { usage: 'rename-marker takes a marker and its new name, e.g. rename-marker Verse "Verse 1"', parse({ args, invalid }) { if (args.length !== 2) throw invalid(this.usage); return { marker: args[0], name: args[1] }; } },
  'move-marker': {
    usage: 'move-marker takes a marker and to <position>, e.g. move-marker Verse to bar 6',
    parse({ args, invalid }) { const s = splitAt(args, 'to'); if (!s || s[0].length !== 1) throw invalid(this.usage); const to = parsePosition(s[1]); if (!to) throw invalid(this.usage); return { marker: s[0][0], to }; },
  },
  'delete-marker': { usage: 'delete-marker takes a marker and confirmed, e.g. delete-marker Bridge confirmed', parse({ args, invalid }) { const a = confirmed(args, invalid, 'delete-marker'); if (a.length !== 1) throw invalid(this.usage); return { marker: a[0] }; } },
  color: {
    usage: 'color takes a track or bus and a colour name or #rrggbb, e.g. color "Synth Pad" purple',
    parse({ args, invalid }) { if (args.length !== 2) throw invalid(this.usage); const argb = parseColor(args[1]); if (argb === null) throw invalid(`"${args[1]}" is not a colour I know: ${Object.keys(COLORS).join(', ')} or #rrggbb`); return { channel: args[0], color: args[1], argb }; },
  },
  comment: { usage: 'comment takes a track or bus and the text, e.g. comment "Vox Lead" "double this later"', parse({ args, invalid }) { if (args.length !== 2) throw invalid(this.usage); return { channel: args[0], comment: args[1] }; } },
  chord: {
    usage: 'chord takes chords at positions, e.g. chord Bb at bar 1, Gm at bar 3',
    parse({ rest, invalid }) {
      const chords = rest.split(',').map((c) => c.trim()).filter(Boolean).map((c) => {
        const m = /^(\S+)\s+at\s+(.+)$/i.exec(c); if (!m) throw invalid(`can't read "${c}"; ${this.usage}`);
        const at = parsePosition(m[2].split(/\s+/)); if (!at) throw invalid(`can't read the position in "${c}"`);
        return { name: m[1], at };
      });
      if (!chords.length) throw invalid(this.usage);
      return { chords };
    },
  },
  'delete-track': { usage: 'delete-track takes a track and confirmed, e.g. delete-track "Tom 9" confirmed', parse({ args, invalid }) { const a = confirmed(args, invalid, 'delete-track'); if (a.length !== 1) throw invalid(this.usage); return { track: a[0] }; } },
  crossfade: {
    usage: 'crossfade takes a track, at <position> (the edit between two clips) and a length, e.g. crossfade Drums at bar 5 1 beat',
    parse({ args, invalid }) { const { track, at, rest } = clipTarget(args, invalid, this.usage); if (!at) throw invalid(this.usage); const length = parseLength(rest); if (!length) throw invalid(this.usage); return { track, at, length }; },
  },
  'slip-clip': {
    usage: 'slip-clip takes a track, optionally at <position>, and by <N> ms (negative is earlier), e.g. slip-clip Drums at bar 1 by -10 ms',
    parse({ args, invalid }) { const { track, at, rest } = clipTarget(args, invalid, this.usage); const m = /^by$/i.test(rest[0] ?? '') && /^ms$/i.test(rest[2] ?? '') && /^[+-]?\d+(?:\.\d+)?$/.test(rest[1] ?? '') && rest.length === 3; if (!m) throw invalid(this.usage); return { track, at, ms: Number(rest[1]) }; },
  },
  velocity: {
    usage: 'velocity takes a track, optionally at <position>, and a velocity 1-127 or a percentage, e.g. velocity Rhodes at bar 1 90 · velocity Rhodes 120%',
    parse({ args, invalid }) {
      const { track, at, rest } = clipTarget(args, invalid, this.usage);
      const m = rest.length === 1 && /^(\d+)(%?)$/.exec(rest[0]); if (!m) throw invalid(this.usage);
      const n = Number(m[1]);
      if (m[2]) { if (n < 1 || n > 400) throw invalid('a velocity percentage is 1 to 400'); return { track, at, percent: n }; }
      if (n < 1 || n > 127) throw invalid('a velocity is 1 to 127'); return { track, at, velocity: n };
    },
  },
  transpose: {
    usage: 'transpose takes a track, optionally at <position>, and semitones, e.g. transpose Rhodes at bar 1 -12',
    parse({ args, invalid }) { const { track, at, rest } = clipTarget(args, invalid, this.usage); const m = rest.length === 1 && /^[+-]?\d+$/.test(rest[0]); if (!m) throw invalid(this.usage); const semitones = Number(rest[0]); if (!semitones || Math.abs(semitones) > 48) throw invalid('transpose takes -48 to +48 semitones, not 0'); return { track, at, semitones }; },
  },
  'clear-chords': { usage: 'clear-chords takes confirmed', parse({ args, invalid }) { const a = confirmed(args, invalid, 'clear-chords'); if (a.length) throw invalid(this.usage); return {}; } },
  'clear-automation': {
    usage: `clear-automation takes ${LANE_PATHS} and optionally from <position> to <position>, e.g. clear-automation luna/main-output/volume from bar 25 to bar 29 · clear-automation luna/vox-lead/send-1-volume (a trailing confirmed is accepted)`,
    // One lane, and undo brings it back, so "confirmed" is not required; accepted because the
    // grammar asks destructive verbs to end with it.
    parse({ args, invalid }) { const a = args.length > 1 && folded(args[args.length - 1]) === 'confirmed' ? args.slice(0, -1) : args; return laneRange(a, invalid, this.usage); },
  },
  'read-automation': {
    usage: `read-automation takes ${LANE_PATHS}, or a whole track or bus for every lane with automation on it, and optionally from <position> to <position>, e.g. read-automation luna/vox-lead/pan from bar 9 to bar 17 · read-automation luna/vox-lead: the channel's automation mode and each breakpoint at bar|beat with its value as LUNA shows it (dB, -inf, 30L/C/15R, plug-in units); nothing is written`,
    parse({ args, invalid }) { return laneRange(args, invalid, this.usage, { channel: true }); },
  },
};

// Colours as LUNA stores them: packed ARGB, alpha ff.
const COLORS = { red: 'e74c3c', orange: 'e67e22', yellow: 'f1c40f', green: '2ecc71', teal: '1abc9c', blue: '3498db', purple: '8e44ad', pink: 'fd79a8', brown: '8d6e63', grey: '95a5a6', gray: '95a5a6', white: 'ffffff', black: '000000' };
export function parseColor(text) {
  const t = folded(text);
  const hex = COLORS[t] ?? (/^#?[0-9a-f]{6}$/.test(t) ? t.replace('#', '') : null);
  return hex ? Number.parseInt(`ff${hex}`, 16) : null;
}
const colorName = (argb) => { const hex = (argb >>> 0).toString(16).padStart(8, '0').slice(2); return Object.entries(COLORS).find(([, h]) => h === hex)?.[0] ?? `#${hex}`; };

// ---- running ------------------------------------------------------------------------------------

export function editSteps(session, { describe } = {}) {
  const writable = async () => {
    const s = await session();
    await s.transport.reload({ flatvalue: true, children: false, commands: false });
    requireCondition(s.transport.recordEnabled.value === false && s.transport.punchedIn.value === false, 'session_busy', 'Session is recording; this change waits until it stops');
    await s.musical.ready();
    return s;
  };
  const tickAt = (s, pos) => {
    const whole = Math.floor(pos.beat);
    const base = s.musical.timeline.tickAt({ bar: pos.bar, beat: whole });
    requireCondition(Number.isSafeInteger(base), 'invalid_position', `${fmt(pos)} is not in the session`);
    return base + Math.round((pos.beat - whole) * Luna.TICKS_PER_BEAT);
  };
  const lengthTicks = (s, pos, len) => (len.unit === 'beats' ? Math.round(len.n * Luna.TICKS_PER_BEAT)
    : s.musical.timeline.tickAt({ bar: pos.bar + len.n, beat: pos.beat }) - tickAt(s, pos));
  const where = (s, tick) => { const bb = s.musical.timeline.barBeat(tick); return fmt({ bar: bb.bar, beat: bb.beat + (bb.tick ? bb.tick / Luna.TICKS_PER_BEAT : 0) }); };

  /**
   * Every automation lane on one track or bus that has breakpoints: the mixer lanes (volume, pan or
   * left-pan/right-pan, sends 1-8) and each plug-in's automatable parameters, for plug-ins with up to
   * PLUGIN_LANES_MAX parameters (a bigger one is named, to read by control path). Read only.
   */
  async function readChannelAutomation(query, range) {
    requireCondition(typeof describe === 'function', 'unsupported', 'Channel discovery is unavailable; read one lane path');
    const seg = String(query).replace(/^luna\//i, '');
    const parts = (await describe('luna')).parts ?? [];
    const part = parts.find((p) => p.path === `luna/${seg}`) ?? parts.find((p) => folded(p.name) === folded(seg));
    requireCondition(part, 'unknown_channel', `No track or bus is named ${JSON.stringify(seg)}; read the Track Sheet for names`);
    const lanes = ['volume', 'pan', 'left-pan', 'right-pan'];
    for (let n = 1; n <= 8; n++) lanes.push(`send-${n}-volume`);
    const skipped = [];
    const node = await describe(part.path);
    for (const fx of node.effects ?? []) {
      if (fx.plugin === 'alias.console') continue;
      const detail = await describe(fx.path).catch(() => null);
      const controls = (detail?.controls ?? []).map((c) => c.path).filter(Boolean);
      if (controls.length > PLUGIN_LANES_MAX) { skipped.push(`${fx.name} (${controls.length} parameters; read-automation <control path>)`); continue; }
      lanes.push(...controls.map((c) => c.slice(part.path.length + 1)));
    }
    const found = []; let mode = null; let checked = 0;
    for (const lane of lanes) {
      let r;
      try { r = await edit.readAutomation(`${part.path}/${lane}`, range); } catch { continue; } // no such lane or not automatable
      checked++; mode = r.automationMode ?? mode;
      if (r.breakpoints) found.push({ control: r.control, path: `${part.path}/${lane}`, breakpoints: r.breakpoints, points: r.points, ...(r.note ? { note: r.note } : {}) });
    }
    return {
      status: 'read', channel: part.name, automationMode: mode, ...(range ? { range: `${fmt(range.from)} to ${fmt(range.to)}` } : {}),
      lanes: found, lanesChecked: checked,
      ...(!found.length ? { note: `no automation on ${part.name}${range ? ' in that range' : ''}` } : {}),
      ...(skipped.length ? { notChecked: skipped } : {}),
    };
  }

  /** The track's active playlist, with its clips freshly read. */
  const lane = async (s, trackQuery) => {
    await s.tracks.reload();
    const t = findTrack(s, trackQuery);
    const pl = s.playlistFor(t);
    requireCondition(pl, 'no_playlist', `${t.name.value} has no active playlist`);
    await pl.clips.reload();
    for (const c of pl.clips.items) await c.reload({ flatvalue: true, children: false, commands: false });
    return { t, pl };
  };
  /** The clip under a position, or the only clip when no position was given. */
  const clipAt = (pl, t, s, at) => {
    const clips = pl.clips.items;
    requireCondition(clips.length, 'no_clip', `${t.name.value} has no clips`);
    if (!at) {
      requireCondition(clips.length === 1, 'ambiguous_clip', `${t.name.value} has ${clips.length} clips (starting at ${clips.map((c) => where(s, c.start.value)).join(', ')}); say which with "at <position>"`);
      return clips[0];
    }
    const tick = tickAt(s, at);
    const hits = clips.filter((c) => c.start.value <= tick && tick < c.stop.value);
    requireCondition(hits.length, 'no_clip', `${t.name.value} has no clip at ${fmt(at)} (clips start at ${clips.map((c) => where(s, c.start.value)).join(', ') || 'none'})`);
    requireCondition(hits.length === 1, 'ambiguous_clip', `${t.name.value} has ${hits.length} stacked clips at ${fmt(at)}`);
    return hits[0];
  };
  const clipRef = (s, c) => ({ clip: c.name.value, uid: c.id, from: where(s, c.start.value), to: where(s, c.stop.value) });
  const marker = async (s, query) => {
    await s.markers.reload();
    const hits = s.markers.items.filter((m) => folded(m.name.value) === folded(query));
    requireCondition(hits.length === 1, hits.length ? 'ambiguous_marker' : 'unknown_marker', hits.length ? `${hits.length} markers are named ${JSON.stringify(query)}` : `No marker is named ${JSON.stringify(query)}; markers: ${s.markers.items.map((m) => m.name.value).join(', ') || 'none'}`);
    return hits[0];
  };
  const channel = async (s, query) => { await s.tracks.reload(); await s.buses.reload(); return findChannel(s, query); };
  /**
   * A MIDI clip's notes, whichever shape the SDK list exposes them in, and only the ones inside the
   * clip: after a split both halves report the whole source's notes with ticks relative to the clip
   * start (negative before it), so the window is [0, clip length).
   */
  const notesOf = (midi, clip) => {
    const l = midi.notes; const a = l?.items ?? l?.value ?? l; const all = Array.isArray(a) ? a : [];
    if (!clip) return all;
    const len = clip.stop.value - clip.start.value;
    return all.filter((n) => n.startTick >= 0 && n.startTick < len);
  };

  const edit = {
    async writeNotes(trackQuery, groups) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      requireCondition(t.trackType.value === 'instrument' || t.trackType.value === 'midi_matrix', 'wrong_track_type', `${t.name.value} is an ${t.trackType.value} track; notes go on an instrument track`);
      const notes = groups.flatMap((g) => {
        const start = tickAt(s, g.at); const stop = start + lengthTicks(s, g.at, g.length);
        return g.pitches.map((pitch) => ({ pitch, startTick: start, stopTick: stop, velocity: g.velocity }));
      });
      // Into the MIDI clip already under these notes when there is one, so a part can be written
      // in several steps and lands in one clip; a new clip only where none covers them.
      const first = Math.min(...notes.map((n) => n.startTick)); const last = Math.max(...notes.map((n) => n.startTick));
      const host = pl.clips.items.find((c) => c.clipType.value === 'midi' && c.start.value <= first && last < c.stop.value);
      if (host) {
        await host.midi.ready();
        const had = notesOf(host.midi, host).length;
        await host.addNotes(notes.map((n) => ({ pitch: n.pitch, tick: n.startTick - host.start.value, lengthTicks: n.stopTick - n.startTick, velocity: n.velocity })));
        await host.midi.refresh();
        const count = notesOf(host.midi, host).length;
        requireCondition(count >= had + notes.length, 'unverified_write', `${t.name.value}'s clip holds ${count} notes after adding ${notes.length} to ${had}; inspect the session`);
        return { status: 'applied', track: t.name.value, ...clipRef(s, host), into: 'existing clip', notesWritten: notes.length, notesInClip: count, pitches: [...new Set(notes.map((n) => pitchName(n.pitch)))], verification: 'independent_readback' };
      }
      const before = new Set(pl.clips.items.map((c) => c.id));
      const made = await pl.createNotes(notes);
      await pl.clips.reload();
      const clip = pl.clips.items.find((c) => c.id === made?.clip?.id) ?? pl.clips.items.find((c) => !before.has(c.id));
      requireCondition(clip, 'unverified_command', `no clip appeared on ${t.name.value} after writing ${notes.length} notes; inspect the session`);
      await clip.reload({ flatvalue: true, children: false, commands: false });
      await clip.midi.ready();
      const have = notesOf(clip.midi, clip);
      const count = have.length || (made?.notes?.length ?? null);
      requireCondition(count === null || count >= notes.length, 'unverified_write', `${t.name.value}'s clip holds ${count} notes after writing ${notes.length}; inspect the session`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, clip), into: 'new clip', notesWritten: notes.length, notesInClip: count, pitches: [...new Set(notes.map((n) => pitchName(n.pitch)))], verification: 'independent_readback' };
    },

    async readNotes(trackQuery) {
      const s = await session();
      await s.musical.ready();
      const { t, pl } = await lane(s, trackQuery);
      const clips = [];
      for (const c of pl.clips.items) {
        let notes = [];
        try { await c.midi.ready(); notes = notesOf(c.midi, c).map((n) => `${pitchName(n.pitch)} ${where(s, c.start.value + n.startTick)}${n.stopTick === undefined ? '' : `-${where(s, c.start.value + n.stopTick)}`}${n.velocity !== 100 ? ` v${n.velocity}` : ''}${n.muted ? ' muted' : ''}`); } catch {}
        clips.push({ ...clipRef(s, c), type: c.clipType.value ?? null, muted: c.muted.value === true, notes });
      }
      return { status: 'read', track: t.name.value, playlist: pl.name.value, clips };
    },

    /** Delete a clip's notes, all of them or those starting inside a bar range, after loading the
     * list (notes are empty until midi.ready()); read back and counted before it is reported. */
    async clearNotes(trackQuery, at, range) {
      const s = await writable();
      await s.musical.ready();
      const { t, pl } = await lane(s, trackQuery);
      const from = range ? tickAt(s, range.from) : null; const to = range ? tickAt(s, range.to) : null;
      if (range) requireCondition(from < to, 'invalid_range', 'from must come before to');
      const candidates = at ? [clipAt(pl, t, s, at)] : range ? pl.clips.items.filter((c) => c.start.value < to && c.stop.value > from) : pl.clips.items;
      const clips = candidates.filter((c) => c.clipType.value !== 'audio');
      requireCondition(clips.length, 'no_clip', `${t.name.value} has no MIDI clips${range ? ` between ${fmt(range.from)} and ${fmt(range.to)}` : ''}`);
      const report = []; let deleted = 0;
      for (const c of clips) {
        await c.midi.ready();
        const all = notesOf(c.midi, c);
        const inside = all.filter((n) => !range || (c.start.value + n.startTick >= from && c.start.value + n.startTick < to));
        if (!inside.length) { report.push({ ...clipRef(s, c), deleted: 0, left: all.length }); continue; }
        await c.midi.deleteNotes(inside);
        await c.midi.refresh();
        const left = notesOf(c.midi, c).length;
        requireCondition(left === all.length - inside.length, 'unverified_write', `${t.name.value}'s clip holds ${left} notes after deleting ${inside.length} of ${all.length}; inspect the session`);
        deleted += inside.length;
        report.push({ ...clipRef(s, c), deleted: inside.length, left });
      }
      if (!deleted) return { status: 'already', track: t.name.value, clips: report, note: range ? 'no notes start in that range' : 'no notes to clear' };
      return { status: 'applied', track: t.name.value, ...(range ? { range: `${fmt(range.from)} to ${fmt(range.to)}` } : {}), notesDeleted: deleted, clips: report, verification: 'independent_readback' };
    },

    async splitClip(trackQuery, at) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const tick = tickAt(s, at);
      requireCondition(tick > c.start.value && tick < c.stop.value, 'invalid_position', `${fmt(at)} is an edge of the clip, not inside it`);
      await c.split(tick);
      await pl.clips.reload();
      for (const x of pl.clips.items) await x.reload({ flatvalue: true, children: false, commands: false });
      const left = pl.clips.items.find((x) => x.stop.value === tick); const right = pl.clips.items.find((x) => x.start.value === tick);
      requireCondition(left && right, 'unverified_command', `no clip boundary at ${fmt(at)} after the split; inspect the session`);
      return { status: 'applied', track: t.name.value, at: fmt(at), clips: [clipRef(s, left), clipRef(s, right)], verification: 'independent_readback' };
    },

    async moveClip(trackQuery, at, to) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const tick = tickAt(s, to);
      if (c.start.value === tick) return { status: 'already', track: t.name.value, ...clipRef(s, c) };
      const before = where(s, c.start.value);
      const moved = await c.move(tick);
      await pl.clips.reload();
      const after = pl.clips.items.find((x) => x.id === (moved?.id ?? c.id)) ?? pl.clips.items.find((x) => x.start.value === tick);
      requireCondition(after, 'unverified_command', `no clip at ${fmt(to)} after the move; inspect the session`);
      await after.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(after.start.value === tick, 'unverified_write', `the clip starts at ${where(s, after.start.value)}, not ${fmt(to)}`);
      return { status: 'applied', track: t.name.value, before, ...clipRef(s, after), verification: 'independent_readback' };
    },

    async trimClip(trackQuery, at, from, to) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const a = tickAt(s, from); const b = tickAt(s, to);
      requireCondition(a < b, 'invalid_range', 'trim needs from before to');
      if (c.start.value === a && c.stop.value === b) return { status: 'already', track: t.name.value, ...clipRef(s, c) };
      await c.trim(a, b);
      await c.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(c.start.value === a && c.stop.value === b, 'unverified_write', `the clip reads ${where(s, c.start.value)} to ${where(s, c.stop.value)} after trimming to ${fmt(from)} to ${fmt(to)}`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, c), verification: 'independent_readback' };
    },

    async fadeClip(trackQuery, at, direction, length) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const type = c.clipType.value;
      requireCondition(type !== 'midi' && t.trackType.value !== 'instrument', 'unsupported', `${t.name.value}'s clip is MIDI; LUNA fades apply to audio clips. Bounce it to audio first`);
      const edge = direction === 'in' ? c.start.value : c.stop.value;
      const pos = s.musical.timeline.barBeat(edge);
      const ticks = lengthTicks(s, { bar: pos.bar, beat: pos.beat }, length);
      requireCondition(ticks > 0 && ticks <= c.stop.value - c.start.value, 'invalid_range', `a ${length.n} ${length.unit} fade is longer than the clip`);
      if (direction === 'in') await c.setFadeIn(ticks); else await c.setFadeOut(ticks);
      await pl.compiledClips.load();
      const cc = pl.compiledClips.items.find((x) => x.clipUid.value === c.id);
      const fade = cc ? (direction === 'in' ? cc.fadeIn.value : cc.fadeOut.value) : undefined;
      requireCondition(fade, 'unverified_write', `no fade ${direction} reads back on ${c.name.value}; inspect the session`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, c), fade: direction, length: `${length.n} ${length.unit}`, shape: fade.shape, verification: 'independent_readback' };
    },

    async muteClip(trackQuery, at, muted) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      if (c.muted.value === muted) return { status: 'already', track: t.name.value, ...clipRef(s, c), muted };
      await c.setMuted(muted);
      await c.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(c.muted.value === muted, 'unverified_write', `the clip reads ${c.muted.value ? 'muted' : 'unmuted'} after the change`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, c), muted, verification: 'independent_readback' };
    },

    async clipGain(trackQuery, at, dB) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const before = c.gain.value;
      if (typeof before === 'number' && Math.abs(before - dB) < 0.05) return { status: 'already', track: t.name.value, ...clipRef(s, c), gain: before };
      await c.gain.set(dB);
      await c.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(typeof c.gain.value === 'number' && Math.abs(c.gain.value - dB) < 0.05, 'unverified_write', `clip gain reads ${c.gain.value} after setting ${dB}`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, c), before, gain: c.gain.value, verification: 'independent_readback' };
    },

    async duplicateClip(trackQuery, at) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const before = new Set(pl.clips.items.map((x) => x.id));
      const made = await c.duplicate();
      await pl.clips.reload();
      const copy = pl.clips.items.find((x) => x.id === made?.id) ?? pl.clips.items.find((x) => !before.has(x.id));
      requireCondition(copy, 'unverified_command', `no new clip appeared on ${t.name.value}; inspect the session`);
      await copy.reload({ flatvalue: true, children: false, commands: false });
      return { status: 'applied', track: t.name.value, source: clipRef(s, c), copy: clipRef(s, copy), verification: 'independent_readback' };
    },

    async deleteClip(trackQuery, at) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const ref = clipRef(s, c);
      await c.delete();
      await pl.clips.reload();
      requireCondition(!pl.clips.items.some((x) => x.id === ref.uid), 'unverified_command', `${ref.clip} is still on ${t.name.value}; inspect the session`);
      return { status: 'applied', track: t.name.value, deleted: ref, verification: 'independent_readback' };
    },

    async renameMarker(query, name) {
      const s = await writable();
      const m = await marker(s, query);
      const before = m.name.value;
      if (before === name) return { status: 'already', name };
      await m.rename(name);
      await s.markers.reload();
      const after = s.markers.items.find((x) => x.id === m.id);
      requireCondition(after && after.name.value === name, 'unverified_write', `the marker reads ${JSON.stringify(after?.name.value)} after renaming to ${JSON.stringify(name)}`);
      return { status: 'applied', before, name, bar: s.musical.timeline.barBeat(after.location.value).bar, verification: 'independent_readback' };
    },

    async moveMarker(query, to) {
      const s = await writable();
      const m = await marker(s, query);
      const tick = tickAt(s, to);
      const before = where(s, m.location.value);
      if (m.location.value === tick) return { status: 'already', marker: m.name.value, at: before };
      await m.moveTo(tick);
      await s.markers.reload();
      const after = s.markers.items.find((x) => x.id === m.id);
      requireCondition(after && after.location.value === tick, 'unverified_write', `${m.name.value} reads at ${after ? where(s, after.location.value) : 'nowhere'} after moving to ${fmt(to)}`);
      return { status: 'applied', marker: m.name.value, before, at: fmt(to), verification: 'independent_readback' };
    },

    async deleteMarker(query) {
      const s = await writable();
      const m = await marker(s, query);
      const name = m.name.value; const at = where(s, m.location.value);
      await m.delete();
      await s.markers.reload();
      requireCondition(!s.markers.items.some((x) => x.id === m.id), 'unverified_command', `${name} is still in the marker list; inspect the session`);
      return { status: 'applied', deleted: { marker: name, at }, verification: 'independent_readback' };
    },

    async color(query, argb, asked) {
      const s = await writable();
      const ch = await channel(s, query);
      await ch.reload({ flatvalue: true, children: false, commands: false });
      const before = ch.color.value;
      if (before === argb) return { status: 'already', channel: ch.name.value, color: asked };
      await ch.color.set(argb);
      await ch.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(ch.color.value === argb, 'unverified_write', `${ch.name.value} colour reads ${ch.color.value} after setting ${argb}`);
      return { status: 'applied', channel: ch.name.value, before: typeof before === 'number' ? colorName(before) : null, color: asked, verification: 'independent_readback' };
    },

    async comment(query, text) {
      const s = await writable();
      const ch = await channel(s, query);
      await ch.reload({ flatvalue: true, children: false, commands: false });
      const before = ch.comments.value ?? '';
      if (before === text) return { status: 'already', channel: ch.name.value, comment: text };
      await ch.comments.set(text);
      await ch.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(ch.comments.value === text, 'unverified_write', `${ch.name.value} comment reads ${JSON.stringify(ch.comments.value)} after the change`);
      return { status: 'applied', channel: ch.name.value, before, comment: text, verification: 'independent_readback' };
    },

    async chord(chords) {
      const s = await writable();
      const list = s.musical.chords;
      // Chords.at(tick) is the chord in effect at a tick; a chord placed exactly there is matched by location.
      const placedAt = async (tick) => { await list.reload(); return list.items.find((x) => x.location.value === tick); };
      const out = [];
      for (const c of chords) {
        const tick = tickAt(s, c.at);
        const existing = await placedAt(tick);
        if (existing && folded(existing.name.value) === folded(c.name)) { out.push({ chord: c.name, at: fmt(c.at), status: 'already' }); continue; }
        if (existing) await existing.rename(c.name); else await s.musical.addChord(tick, c.name);
        const after = await placedAt(tick);
        requireCondition(after && folded(after.name.value) === folded(c.name), 'unverified_write', `the chord at ${fmt(c.at)} reads ${JSON.stringify(after?.name.value)} after setting ${c.name}`);
        out.push({ chord: after.name.value, at: fmt(c.at), status: existing ? 'replaced' : 'applied' });
      }
      await list.reload();
      return { status: out.every((x) => x.status === 'already') ? 'already' : 'applied', chords: out, inTrack: list.items.length, verification: 'independent_readback' };
    },

    async crossfade(trackQuery, at, length) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const tick = tickAt(s, at);
      const left = pl.clips.items.find((c) => c.stop.value === tick); const right = pl.clips.items.find((c) => c.start.value === tick);
      requireCondition(left && right, 'no_edit', `${t.name.value} has no two clips meeting at ${fmt(at)} (clips: ${pl.clips.items.map((c) => `${where(s, c.start.value)}-${where(s, c.stop.value)}`).join(', ') || 'none'})`);
      requireCondition(left.clipType.value !== 'midi' && t.trackType.value !== 'instrument', 'unsupported', `${t.name.value}'s clips are MIDI; LUNA crossfades apply to audio clips`);
      const ticks = lengthTicks(s, at, length);
      await left.crossfade(right, ticks);
      // LUNA reports a crossfade as a fade-out on the left clip and a fade-in on the right, each
      // pointing at the other (contributorClipUid); read both sides fresh.
      await pl.compiledClips.load(); await pl.compiledClips.reload();
      const byClip = (id) => pl.compiledClips.items.find((x) => x.clipUid.value === id);
      const outFade = byClip(left.id)?.fadeOut.value; const inFade = byClip(right.id)?.fadeIn.value;
      const linked = (f, other) => f && (f.crossfade || f.contributorClipUid === other);
      const cross = linked(outFade, right.id) || linked(inFade, left.id);
      requireCondition(cross || (outFade && inFade), 'unverified_write', `no crossfade reads back at ${fmt(at)} on ${t.name.value}; inspect the session`);
      return { status: 'applied', track: t.name.value, at: fmt(at), length: `${length.n} ${length.unit}`, left: clipRef(s, left), right: clipRef(s, right), shape: (outFade ?? inFade)?.shape ?? null, verification: cross ? 'independent_readback' : 'fades_present_on_both_sides' };
    },

    async slipClip(trackQuery, at, ms) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      const before = c.sourceStart.value;
      await c.slip(Math.round(ms * 1e6));
      await c.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(c.sourceStart.value !== before, 'unverified_write', `the clip's source start did not move after slipping ${ms} ms (LUNA ignores a slip past either end of the source)`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, c), slippedMs: ms, sourceStartBefore: before, sourceStart: c.sourceStart.value, verification: 'independent_readback' };
    },

    async velocity(trackQuery, at, { velocity, percent }) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      await c.midi.ready();
      const notes = notesOf(c.midi, c);
      requireCondition(notes.length, 'no_notes', `${c.name.value} has no notes`);
      const target = (n) => Math.max(1, Math.min(127, percent ? Math.round(n.velocity * percent / 100) : velocity));
      const changes = notes.filter((n) => n.velocity !== target(n)).map((n) => ({ note: n, velocity: target(n) }));
      if (!changes.length) return { status: 'already', track: t.name.value, ...clipRef(s, c), notes: notes.length };
      await c.midi.setVelocities(changes);
      await c.midi.refresh?.();
      await c.midi.ready();
      const after = notesOf(c.midi, c);
      const wrong = after.filter((n) => n.velocity !== target(n));
      requireCondition(!wrong.length, 'unverified_write', `${wrong.length} of ${after.length} notes did not take the velocity; inspect the clip`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, c), notes: after.length, changed: changes.length, ...(percent ? { percent } : { velocity }), verification: 'independent_readback' };
    },

    async transpose(trackQuery, at, semitones) {
      const s = await writable();
      const { t, pl } = await lane(s, trackQuery);
      const c = clipAt(pl, t, s, at);
      await c.midi.ready();
      const notes = notesOf(c.midi, c);
      requireCondition(notes.length, 'no_notes', `${c.name.value} has no notes`);
      const out = notes.filter((n) => n.pitch + semitones < 0 || n.pitch + semitones > 127);
      requireCondition(!out.length, 'out_of_range', `${out.length} notes would leave the MIDI range`);
      const want = notes.map((n) => ({ pitch: n.pitch + semitones, tick: n.startTick, lengthTicks: Math.max(1, (n.stopTick ?? n.startTick + Luna.TICKS_PER_BEAT) - n.startTick), velocity: n.velocity, channel: n.channel })).sort((a, b) => a.tick - b.tick || a.pitch - b.pitch);
      // Delete then re-add inside one transaction where the SDK offers one, so LUNA undoes it as one step.
      const work = async () => { await c.midi.deleteNotes(notes); await c.addNotes(want); };
      if (typeof s.transaction === 'function') await s.transaction(`Transpose ${semitones > 0 ? '+' : ''}${semitones}`, work); else await work();
      await c.midi.refresh?.();
      await c.midi.ready();
      const after = notesOf(c.midi, c).map((n) => `${n.startTick}:${n.pitch}`).sort();
      const expected = want.map((n) => `${n.tick}:${n.pitch}`).sort();
      requireCondition(after.join() === expected.join(), 'unverified_write', `the clip holds ${after.length} notes after transposing ${notes.length}, and they do not all match; inspect the clip`);
      return { status: 'applied', track: t.name.value, ...clipRef(s, c), notes: after.length, semitones, pitches: [...new Set(want.map((n) => pitchName(n.pitch)))], verification: 'independent_readback' };
    },

    async clearChords() {
      const s = await writable();
      const list = s.musical.chords;
      await list.reload();
      const before = list.items.length;
      if (!before) return { status: 'already', chords: 0 };
      await s.musical.clearChords();
      await list.reload();
      requireCondition(!list.items.length, 'unverified_command', `${list.items.length} chords remain; inspect the session`);
      return { status: 'applied', removed: before, verification: 'independent_readback' };
    },

    /** Remove an automation lane's breakpoints, all of them or those in a range, read back empty. */
    async clearAutomation(pathQuery, range) {
      requireCondition(lanePath(pathQuery), 'unsupported', `clear-automation takes ${LANE_PATHS}, not ${JSON.stringify(pathQuery)}`);
      const s = await writable();
      await s.tracks.reload(); await s.buses.reload();
      const { ch, lane, label } = await laneTarget(s, pathQuery, { findChannel, describe });
      const all = lane.breakpoints;
      const start = range ? tickAt(s, range.from) : null; const stop = range ? tickAt(s, range.to) : null;
      if (range) requireCondition(start <= stop, 'invalid_range', 'from must not come after to');
      if (!all.length) return { status: 'already', channel: ch.name.value, control: label, breakpoints: 0 };
      const from = start ?? Math.min(...all.map((b) => b.tick)); const to = stop ?? Math.max(...all.map((b) => b.tick));
      const inRange = all.filter((b) => b.tick >= from && b.tick <= to);
      if (!inRange.length) return { status: 'already', channel: ch.name.value, control: label, note: 'no breakpoints in that range' };
      // The SDK's own wait times out with no_effect; the readback below says what is left.
      try { await lane.clear(from, to); } catch (e) { if (e?.code !== 'no_effect') throw e; }
      await lane.load();
      const left = lane.breakpoints.filter((b) => b.tick >= from && b.tick <= to);
      requireCondition(!left.length, 'unverified_write', `${left.length} breakpoints remain between ${where(s, from)} and ${where(s, to)} on ${ch.name.value} ${label}`);
      return { status: 'applied', channel: ch.name.value, control: label, removed: inRange.length, range: `${where(s, from)} to ${where(s, to)}`, remaining: lane.breakpoints.length, verification: 'independent_readback' };
    },

    /**
     * An automation lane's breakpoints, all or those in a range, each at bar|beat with its value as
     * LUNA shows it, and the channel's automation mode. Read only.
     */
    async readAutomation(pathQuery, range, whole = false) {
      if (whole) return readChannelAutomation(pathQuery, range);
      requireCondition(lanePath(pathQuery), 'unsupported', `read-automation takes ${LANE_PATHS}, not ${JSON.stringify(pathQuery)}`);
      const s = await session();
      await s.musical.ready();
      await s.tracks.reload(); await s.buses.reload();
      const { ch, lane, label, codec: codecOf } = await laneTarget(s, pathQuery, { findChannel, describe });
      await ch.reload({ flatvalue: true, children: false, commands: false });
      const start = range ? tickAt(s, range.from) : null; const stop = range ? tickAt(s, range.to) : null;
      if (range) requireCondition(start <= stop, 'invalid_range', 'from must not come after to');
      const all = lane.breakpoints;
      const inRange = range ? all.filter((b) => b.tick >= start && b.tick <= stop) : all;
      const shown = inRange.slice(0, READ_AUTOMATION_MAX);
      const codec = shown.length ? await codecOf() : null;
      const points = [];
      for (const b of shown) points.push({ at: where(s, b.tick), value: await codec.show(b.value) });
      return {
        status: 'read', channel: ch.name.value, control: label, automationMode: ch.automationMode.value ?? null,
        ...(range ? { range: `${fmt(range.from)} to ${fmt(range.to)}` } : {}),
        breakpoints: inRange.length, points,
        ...(codec?.scale ? { laneScale: codec.scale } : {}),
        ...(!inRange.length ? { note: range && all.length ? `no breakpoints in that range (${all.length} elsewhere on the lane)` : 'the lane is empty' } : {}),
        ...(inRange.length > shown.length ? { note: `${inRange.length - shown.length} more; read a narrower range with from <position> to <position>` } : {}),
      };
    },

    async deleteTrack(trackQuery) {
      const s = await writable();
      await s.tracks.reload();
      const t = findTrack(s, trackQuery);
      const name = t.name.value; const uid = t.id;
      await s.deleteTracks([uid]);
      await s.tracks.reload();
      requireCondition(!s.tracks.items.some((x) => x.id === uid), 'unverified_command', `${name} is still in the track list; inspect the session`);
      return { status: 'applied', deleted: { track: name, uid }, verification: 'independent_readback' };
    },
  };
  return edit;
}

// ---- registration: grammar + which dep runs it --------------------------------------------------

const RUN = {
  'write-notes': (p, d) => d.writeNotes(p.track, p.groups),
  'read-notes': (p, d) => d.readNotes(p.track),
  'clear-notes': (p, d) => d.clearNotes(p.track, p.at, p.range),
  split: (p, d) => d.splitClip(p.track, p.at),
  'move-clip': (p, d) => d.moveClip(p.track, p.at, p.to),
  'trim-clip': (p, d) => d.trimClip(p.track, p.at, p.from, p.to),
  fade: (p, d) => d.fadeClip(p.track, p.at, p.direction, p.length),
  'mute-clip': (p, d) => d.muteClip(p.track, p.at, p.muted),
  'clip-gain': (p, d) => d.clipGain(p.track, p.at, p.dB),
  'duplicate-clip': (p, d) => d.duplicateClip(p.track, p.at),
  'delete-clip': (p, d) => d.deleteClip(p.track, p.at),
  'rename-marker': (p, d) => d.renameMarker(p.marker, p.name),
  'move-marker': (p, d) => d.moveMarker(p.marker, p.to),
  'delete-marker': (p, d) => d.deleteMarker(p.marker),
  color: (p, d) => d.color(p.channel, p.argb, p.color),
  comment: (p, d) => d.comment(p.channel, p.comment),
  chord: (p, d) => d.chord(p.chords),
  'delete-track': (p, d) => d.deleteTrack(p.track),
  crossfade: (p, d) => d.crossfade(p.track, p.at, p.length),
  'slip-clip': (p, d) => d.slipClip(p.track, p.at, p.ms),
  velocity: (p, d) => d.velocity(p.track, p.at, { velocity: p.velocity, percent: p.percent }),
  transpose: (p, d) => d.transpose(p.track, p.at, p.semitones),
  'clear-chords': (p, d) => d.clearChords(),
  'clear-automation': (p, d) => d.clearAutomation(p.path, p.range),
  'read-automation': (p, d) => d.readAutomation(p.path, p.range, p.channel === true),
};
const STRUCTURAL = new Set(['delete-track']);
export const EDIT_STEPS = Object.fromEntries(Object.entries(GRAMMAR).map(([verb, g]) => [verb, { usage: g.usage, parse: g.parse.bind(g), run: RUN[verb], ...(STRUCTURAL.has(verb) ? { structural: true } : {}) }]));
registerSteps(EDIT_STEPS);
