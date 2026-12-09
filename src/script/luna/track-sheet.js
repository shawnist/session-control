// Build a fresh track sheet for the focused LUNA session.

import { effectLabel } from './effect-summary.js';

const SHOWN = ['volume', 'gain', 'pan', 'left-pan', 'right-pan', 'preamp-gain'];
const FLAGS = { mute: 'muted', solo: 'solo', 'record-arm': 'armed' };
const KEYS_MAJOR = { 0: 'C', 1: 'G', 2: 'D', 3: 'A', 4: 'E', 5: 'B', 6: 'F#', 7: 'C#', '-1': 'F', '-2': 'Bb', '-3': 'Eb', '-4': 'Ab', '-5': 'Db', '-6': 'Gb', '-7': 'Cb' };
const KEYS_MINOR = { 0: 'A', 1: 'E', 2: 'B', 3: 'F#', 4: 'C#', 5: 'G#', 6: 'D#', 7: 'A#', '-1': 'D', '-2': 'G', '-3': 'C', '-4': 'F', '-5': 'Bb', '-6': 'Eb', '-7': 'Ab' };

const leaf = (path) => path.split('/').pop();
const on = (c) => c && (c.on === true || /^(true|on)$/i.test(String(c.display)));
const hidden = (part) => /^(click|count_in)$/.test(part.state?.track_type ?? '') || /^cue_/.test(part.state?.bus_type ?? '');

function effectLines(effects) {
  // alias.console is an engine-declared reference to this channel's console slot. Matching
  // names alone never establish identity: a second real insert can be the same product.
  const consoles = effects.filter((e) => e.slot === 'console' && e.plugin && e.plugin !== 'alias.console');
  const target = consoles.length === 1 ? consoles[0] : null;
  const aliases = target ? effects.filter((e) => e.plugin === 'alias.console' && e !== target) : [];
  return effects.filter((e) => !aliases.includes(e)).map((e) => {
    const aliasNote = e === target && aliases.length
      ? ` (same processor; insert ${aliases.map((a) => `${a.slot} alias: ${a.path}`).join('; insert ')})`
      : '';
    return `  ${e.path} · ${effectLabel(e)}${e.slot === 'instrument' ? ' (instrument)' : ''}${e.bypassed === true ? ' · bypassed' : ''}${aliasNote}`;
  });
}

async function sessionLine(s) {
  await s.musical.ready();
  await s.transport.reload({ flatvalue: true, children: false, commands: false });
  await s.markers.reload();
  const tl = s.musical.timeline;
  const bits = [`Session ${JSON.stringify(s.name.value)}`];
  const tempo = s.musical.tempoEventAt(0)?.tempo.value;
  if (tempo) bits.push(`${tempo} BPM`);
  const sig = s.musical.timeSignatures.items.find((x) => x.bar.value === 1);
  if (sig) bits.push(`${sig.numerator.value}/${sig.denominator.value}`);
  const key = s.musical.keySignatures.items.find((k) => k.tick.value === 0);
  if (key) bits.push(`${(key.isMinor.value ? KEYS_MINOR : KEYS_MAJOR)[key.sharpsAndFlats.value] ?? '?'} ${key.isMinor.value ? 'minor' : 'major'}`);
  const t = s.transport;
  bits.push(t.recordEnabled.value ? 'recording' : t.playing.value ? 'playing' : 'stopped');
  bits.push(t.looping.value ? `loop from bar ${tl.barBeat(t.loopStart.value).bar} to bar ${tl.barBeat(t.loopStop.value).bar}` : 'loop off');
  const markers = s.markers.sorted.map((m) => `${m.name.value} ${tl.barBeat(m.location.value).bar}`);
  bits.push(markers.length ? `markers: ${markers.join(', ')}` : 'no markers');
  return bits.join(' · ');
}

/** Where each channel's outputs go, by channel id: { main: bus name, sends: { 'send-1': bus name } }. */
async function routing(s) {
  await s.tracks.reload(); await s.buses.reload();
  const names = new Map(s.buses.items.map((b) => [b.id, b.name.value]));
  const out = new Map();
  for (const ch of [...s.tracks.items, ...s.buses.items]) {
    try {
      await ch.outputs.load();
      const r = { sends: {} };
      for (const o of ch.outputs.items) {
        await o.reload({ levels: 3, flatvalue: true, commands: false });
        const to = (o.destinations.value || []).map((d) => names.get(d.busUid) ?? d.busUid);
        if (o.id === 'main') r.main = to.join(', ') || 'none';
        const n = /^send_(\d+)$/.exec(o.id);
        if (n && to.length) r.sends[`send-${Number(n[1]) + 1}`] = to.join(', ');
      }
      out.set(ch.id, r);
    } catch {}
  }
  return out;
}

export async function trackSheet({ describe, session, forgetParts }) {
  // Always the focused session as it is now, never a track list cached from an earlier one.
  if (forgetParts) await forgetParts();
  const s = await session();
  const lines = [await sessionLine(s), 'Track controls: volume, pan, mute, solo, record-arm (shown as muted · solo · armed); sends: send-N-volume. Plug-in controls: read <plug-in path>'];
  const routes = await routing(s);
  const device = await describe('luna');
  for (const p of device.parts || []) {
    let part;
    try { part = await describe(p.path); } catch (e) { lines.push(`${p.path} · ${p.name} · unreadable: ${e.message}`); continue; }
    if (hidden(part)) continue;
    const controls = new Map((part.controls || []).map((c) => [leaf(c.path), c]));
    const kind = part.state?.track_type ?? (part.state?.bus_type === 'master' ? 'master' : part.state?.bus_type ? `${part.state.bus_type} bus` : '');
    const bits = [part.path, part.name, kind].filter(Boolean);
    for (const id of SHOWN) if (controls.has(id)) {
      const c = controls.get(id);
      bits.push(`${id} ${c.display}${c.unavailable ? ` (unavailable: ${c.unavailable})` : ''}`);
    }
    if (controls.has('preamp-gain')) bits.push(`physical input ${part.state?.input_desc?.name ?? 'unknown'}`);
    for (const [id, word] of Object.entries(FLAGS)) if (on(controls.get(id))) bits.push(word);
    const r = routes.get(leaf(part.enginePath ?? '')) ?? null;
    if (r?.main && r.main !== 'Main Output' && part.state?.bus_type !== 'master') bits.push(`out ${r.main}`);
    lines.push(bits.join(' · '));
    for (const [send, bus] of Object.entries(r?.sends ?? {})) {
      const level = (controls.get(`${send}-volume`) ?? controls.get(`${send}-gain`))?.display;
      lines.push(`  ${send} -> ${bus}${level ? ` ${level}` : ''}`);
    }
    lines.push(...effectLines(part.effects || []));
  }
  return lines.join('\n');
}
