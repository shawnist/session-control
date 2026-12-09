// `say`: the plain one-line account of a step list, built from the same checked statuses the
// result carries. It exists so the agent's reply can be this line and nothing more: an agent left
// to write its own account tells the story of the calls, restates before and after in prose and
// adds offers, which is most of what the musician waits for after the change has already landed.
// A read has no `say` (the answer is the data); a failure is always in it, in capitals.

const DB_CONTROL = /^(volume|gain|send-\d+-volume)$/;
const DB_VALUE = /^(-?\d+(\.\d+)?|-∞|-inf)$/;
const MESSAGE_MAX = 300;
const PARTS_MAX = 12;

const shown = (control, v) => (v === null || v === undefined ? '?' : DB_CONTROL.test(control) && DB_VALUE.test(String(v)) ? `${v} dB` : String(v));

/** "luna/vox-lead/send-1-volume" as { label: "Vox Lead send 1 volume", control: "send-1-volume" }. */
function controlLabel(path, labels) {
  const segs = String(path).split('/');
  if (segs[0] !== 'luna' || segs.length < 3) return { label: String(path), control: segs[segs.length - 1] };
  const name = labels.get(segs[1]) ?? segs[1];
  return { label: `${name} ${segs.slice(2).join(' ').replace(/-/g, ' ')}`, control: segs[segs.length - 1] };
}

const clip = (s) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > MESSAGE_MAX ? `${t.slice(0, MESSAGE_MAX)}…` : t; };
const notDone = (what, error) => `NOT DONE: ${what}: ${clip(error?.message ?? error?.code ?? 'failed')}`;

function pointText(p) {
  if (!p || typeof p !== 'object') return String(p);
  const at = p.bar !== undefined ? ` at bar ${p.bar}` : p.position !== undefined ? ` at ${p.position}` : '';
  if (p.dB !== undefined) return `${p.dB}${typeof p.dB === 'number' ? ' dB' : ''}${at}`;
  const key = Object.keys(p).find((k) => !['bar', 'position', 'tick', 'ticks', 'normalized'].includes(k));
  return `${key === undefined ? '?' : p[key]}${at}`;
}

/** One applied (or already-true) step in words, or null when this verb has no specific wording. */
function applied(verb, r, already) {
  if (!r || typeof r !== 'object') return null;
  switch (verb) {
    case 'insert':
      if (!r.pluginName || !r.trackName) return null;
      return already ? `${r.pluginName} was already on ${r.trackName}` : `${r.pluginName} added to ${r.trackName}`;
    case 'bypass':
      if (!r.plugin || !r.track || typeof r.bypassed !== 'boolean') return null;
      return `${r.plugin} on ${r.track} ${already ? 'was already ' : ''}${r.bypassed ? 'bypassed' : 'active (bypass off)'}`;
    case 'automate':
      if (!r.channel || !r.control || !Array.isArray(r.points)) return null;
      return `${r.channel} ${String(r.control).replace(/-/g, ' ')} automated: ${r.points.map(pointText).join(' → ')}`;
    case 'clear-automation':
      if (!r.channel || !r.control) return null;
      return `${r.channel} ${String(r.control).replace(/-/g, ' ')} automation cleared${r.removed !== undefined ? ` (${r.removed} point${r.removed === 1 ? '' : 's'}${r.range ? `, ${r.range}` : ''})` : ''}`;
    case 'loop':
      if (r.fromBar === undefined) return r.looping === false ? 'loop off' : null;
      return `loop ${already ? 'was already ' : ''}bars ${r.fromBar} to ${r.toBar}`;
    case 'locate': return r.marker !== undefined ? `playhead at ${r.marker}` : r.target?.bar !== undefined ? `playhead at bar ${r.target.bar}` : null;
    case 'play': return r.playing === true ? (already ? 'already playing' : 'playing') : null;
    case 'stop': return r.playing === false ? (already ? 'already stopped' : 'stopped') : null;
    case 'tempo': return r.bpm !== undefined ? (already ? `tempo was already ${r.bpm} BPM` : `tempo ${r.before !== undefined ? `${r.before} → ` : ''}${r.bpm} BPM`) : null;
    case 'key': return r.key ? `key ${r.key}` : null;
    case 'marker': return r.name !== undefined && r.bar !== undefined ? `marker ${r.name} at bar ${r.bar}` : null;
    case 'new-bus': return r.name ? `bus ${r.name} created` : null;
    case 'new-track': return r.name ? `${r.type ? `${r.type} ` : ''}track ${r.name} created${r.instrument?.pluginName ? ` with ${r.instrument.pluginName}` : ''}` : null;
    case 'route': return r.track && r.bus ? `${r.track} routed to ${r.bus}` : null;
    case 'send': return r.track && r.bus ? `${r.track} send to ${r.bus}${r.level !== undefined ? ` at ${shown('volume', r.level)}` : ''}` : null;
    case 'rename': return r.before && r.name ? `${r.before} renamed ${r.name}` : null;
    default: return null;
  }
}

/**
 * The line for a finished step list. `out` is runSteps' per-step records (step, verb, status,
 * controls?, result?, error?); `labels` maps a track's readable id to its name.
 */
export function sayLine(out, labels = new Map()) {
  const parts = [];
  let wrote = false;
  for (const s of out) {
    if (s.status === 'read') continue;
    if (s.status === 'pending' || s.status === 'skipped') { parts.push(`not run: ${s.step}`); wrote = true; continue; }
    if (s.verb === 'set' && Array.isArray(s.controls)) {
      for (const c of s.controls) {
        const { label, control } = controlLabel(c.path, labels);
        if (c.status === 'applied') parts.push(`${label} ${shown(control, c.before)} → ${shown(control, c.after)}`);
        else if (c.status === 'already') parts.push(`${label} was already ${shown(control, c.after)}`);
        else parts.push(notDone(label, c.error));
        wrote = true;
      }
      continue;
    }
    wrote = true;
    if (s.status === 'applied' || s.status === 'already') parts.push(applied(s.verb, s.result, s.status === 'already') ?? `${s.status === 'already' ? 'already so' : 'done'}: ${s.step}`);
    else parts.push(notDone(s.step, s.error ?? { message: s.status }));
  }
  if (!wrote) return undefined;
  // A list refused as a whole carries one error on every step: say it once.
  const refusals = parts.filter((p) => p.startsWith('NOT DONE: '));
  const reasons = new Set(refusals.map((p) => p.slice(p.indexOf(': ', 'NOT DONE: '.length) + 2)));
  if (refusals.length > 1 && refusals.length === parts.length && reasons.size === 1) return `NOT DONE, nothing was changed: ${[...reasons][0]}`;
  const kept = parts.length > PARTS_MAX ? [...parts.filter((p) => p.startsWith('NOT DONE')), ...parts.filter((p) => !p.startsWith('NOT DONE'))].slice(0, PARTS_MAX) : parts;
  return `${kept.join('; ')}${parts.length > kept.length ? `; and ${parts.length - kept.length} more (see steps)` : ''}`;
}
