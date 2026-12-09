// Automation lanes behind the step verbs automate (session-steps.js), read-automation and
// clear-automation (edit-steps.js): which control a path names, and how its lane's values read
// as LUNA shows them.
//
//   luna/<ch>/volume (or gain)                    the main fader: dB, -144 stored is -inf
//   luna/<ch>/pan · left-pan · right-pan          pan as LUNA shows it (30L, C, 15R); a mono channel
//                                                 has one pan, a stereo one left-pan and right-pan (SDK fact 84)
//   luna/<ch>/send-N-volume · send-N-pan …        send N (1-8), named as the Track Sheet names them
//   luna/<ch>/<plug-in>/<control>                 an automatable plug-in parameter: the lane holds
//                                                 normalized positions, shown through the engine's formatter
//
// A lane stores its control's native value (SDK fact 31): dB on a fader, the normalized position on
// a plug-in parameter (parameter-automation.js), and -1..1 on a pan: measured on live LUNA
// 2026-12-03, a mono pan showing "30L" reads value -0.3 (normalized 0.35), and automating it 30L ->
// 15R stored -0.3 and 0.15 in its lane. An existing lane value outside -1..1 means the storage is not
// what was measured, so the step refuses rather than misreading it.

import { Luna } from '../../sdk.js';
import { parseDisplay } from '../../devices/display.js';
import { ActionError, requireCondition } from './errors.js';

// LUNA's gain lane floor: what the engine stores for a fader at -inf (read back as -144).
export const MIN_DB = -144;
const SENDS = 8; // send_0..send_7 (SDK fact 43)
const PAN_IDS = { pan: 'pan', 'left-pan': 'pan_left', 'pan-left': 'pan_left', 'right-pan': 'pan_right', 'pan-right': 'pan_right' };
const MIXER = /^(?:luna\/)?([^/]+)\/(?:send-(\d+)-)?(volume|gain|pan|left-pan|right-pan|pan-left|pan-right)$/i;
const PLUGIN = /^luna\/([^/]+)\/[^/]+\/[^/]+$/i;
export const LANE_PATHS = 'a volume, pan (left-pan or right-pan on a stereo channel), send-N-volume or plug-in control path';

/** What a lane path names, from its text alone: { kind: gain|pan|parameter, channel, ... }, or null. */
export function lanePath(path) {
  const text = String(path ?? '');
  const plugin = PLUGIN.exec(text);
  if (plugin) return { kind: 'parameter', channel: plugin[1] };
  const m = MIXER.exec(text);
  if (!m) return null;
  const send = m[2] === undefined ? null : Number(m[2]);
  if (send !== null && (send < 1 || send > SENDS)) return null;
  const word = m[3].toLowerCase();
  const gain = word === 'volume' || word === 'gain';
  const controlId = gain ? 'gain' : PAN_IDS[word];
  const name = gain ? 'volume' : { pan: 'pan', pan_left: 'left-pan', pan_right: 'right-pan' }[controlId];
  return { kind: gain ? 'gain' : 'pan', channel: m[1], send, controlId, label: `${send ? `send-${send}-` : ''}${name}` };
}

/** A pan position, -100 (hard left) to 100 (hard right), from what LUNA shows or a person writes
 * (30L, L30, C, "30% left", -30%, +15%); null when the text is not a pan. */
export function panPosition(text) {
  const t = String(text ?? '').trim();
  const percent = /^([+-]?)(\d+(?:\.\d+)?)\s*%$/.exec(t);
  let value = null;
  if (percent) value = (percent[1] === '-' ? -1 : 1) * Number(percent[2]);
  else { const p = parseDisplay(t); if (p?.unit === 'pan') value = p.value; }
  return value !== null && Number.isFinite(value) && Math.abs(value) <= 100 ? value + 0 : null;
}

// As LUNA shows pan (seen live: "30L", "C", "15R"; the SDK's MockEngine shows "L30").
const panText = (pos) => { const n = Math.round(Math.abs(pos)); return n === 0 ? 'C' : `${n}${pos < 0 ? 'L' : 'R'}`; };

// Pan lanes store -1 (hard left) .. 1 (hard right); see the header.
const PAN_PER = 0.01; // one displayed step (LUNA shows whole positions)

const GAIN = {
  kind: 'gain', field: 'dB',
  encode(v) {
    requireCondition(v === -Infinity || (typeof v === 'number' && Number.isFinite(v)), 'invalid_value', `a volume breakpoint takes dB or -inf, not ${JSON.stringify(v)}`);
    return v === -Infinity || v < MIN_DB ? MIN_DB : v;
  },
  receipt: (v) => (v <= MIN_DB ? '-inf' : v),
  show: async (v) => (v <= MIN_DB + 0.05 ? '-inf' : `${v.toFixed(1)} dB`),
  near: (a, b) => Math.abs(a - b) <= 0.05,
};

/** The pan codec: -1..1 in the lane, shown as LUNA shows pan. Refuses a lane holding values outside -1..1. */
function panCodec(laneValues) {
  const odd = laneValues.filter((v) => !(v >= -1 - 1e-6 && v <= 1 + 1e-6));
  requireCondition(!odd.length, 'unsupported', `this pan lane holds ${odd.slice(0, 3).join(', ')}, outside the -1..1 LUNA was measured to store; nothing was changed. Use a script and report this`);
  return {
    kind: 'pan', field: 'pan', scale: '-1..1',
    encode(text) {
      const pos = panPosition(text);
      requireCondition(pos !== null, 'invalid_value', `${JSON.stringify(text)} is not a pan; say 30L, C or 15R`);
      return pos / 100;
    },
    receipt: (v) => panText(v * 100),
    show: async (v) => panText(v * 100),
    near: (a, b) => Math.abs(a - b) <= PAN_PER * 0.5,
  };
}

/** A plug-in lane's normalized values as the engine's own formatter shows them (read only). */
function parameterCodec(s, control) {
  const cache = new Map();
  return {
    kind: 'parameter',
    async show(v) {
      if (!cache.has(v)) {
        let text = null;
        try { text = await s.client.raw.post(`${control.path}/get_string_for_normalized_value`, v); } catch {}
        cache.set(v, typeof text === 'string' && text.trim() ? text.trim() : `normalized ${Math.round(v * 10000) / 10000}`);
      }
      return cache.get(v);
    },
  };
}

/**
 * The lane a path names on session `s`, loaded: { ch, control, lane, label, codec() }. Tracks and
 * buses must be loaded; `findChannel` is session-steps.js's lookup, `describe` resolves a plug-in
 * path the way the Track Sheet names it. `codec()` is built on first use.
 */
export async function laneTarget(s, path, { findChannel, describe }) {
  const t = lanePath(path);
  requireCondition(t, 'unsupported', `${JSON.stringify(path)} is not an automation lane; give ${LANE_PATHS}`);
  const ch = findChannel(s, t.channel);
  let control; let label;
  if (t.kind === 'parameter') {
    requireCondition(typeof describe === 'function', 'unsupported', 'Plug-in path discovery is unavailable');
    const node = await describe(path);
    requireCondition(node?.kind === 'control' && node.enginePath?.startsWith(`${ch.path}/effects/`),
      'unknown_control', `${path} is not a plug-in control on ${ch.name.value}; read the Track Sheet for plug-in control paths`);
    control = new Luna.Control(s.client, node.enginePath);
    await control.reload({ flatvalue: true, children: false, commands: false });
    requireCondition(control.controlType.value === 'parameter' && control.automatable.value === true,
      'unsupported', `${path} is not an automatable plug-in parameter`);
    label = control.name.value ?? path.split('/').pop();
  } else {
    await ch.loadStrip();
    let out = ch.main;
    if (t.send) {
      await ch.outputs.load();
      out = ch.outputs.byId(`send_${t.send - 1}`);
      requireCondition(out, 'unknown_output', `${ch.name.value} has no send ${t.send}`);
      await out.controls.reload();
    }
    control = out.controls.byId(t.controlId);
    if (!control) {
      const prefix = t.send ? `send-${t.send}-` : '';
      const stereo = Boolean(out.controls.byId('pan_left'));
      throw new ActionError('unknown_control', t.kind === 'pan'
        ? stereo ? `${ch.name.value} is stereo: its pan is two controls, ${prefix}left-pan and ${prefix}right-pan`
          : `${ch.name.value} is mono: its pan is one control, ${prefix}pan`
        : `${ch.name.value} has no ${t.label} control`);
    }
    await control.reload({ flatvalue: true, children: false, commands: false });
    label = t.label;
  }
  const lane = control.automation;
  await lane.load();
  let made = null;
  const codec = async () => {
    if (!made) made = t.kind === 'gain' ? GAIN : t.kind === 'pan' ? panCodec(lane.breakpoints.map((b) => b.value)) : parameterCodec(s, control);
    return made;
  };
  return { ch, control, lane, label, kind: t.kind, codec };
}
