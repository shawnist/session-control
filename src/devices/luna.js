// LUNA as a device: the focused session's tracks and buses as parts, read through the SDK on
// LUNA's engine (port 4718).
//
//   luna                          the device (focused session, open sessions)
//   luna/vocal                    a track or bus, by name; state shows record arm and type
//   luna/vocal/volume             main output controls (volume, pan, mute) and channel controls (solo),
//                                 named as LUNA labels them; the engine id (gain) works as an alias
//   luna/vocal/send-1-volume      send N's controls
//   luna/vocal/record-arm         the track's record arm, as a two-state control; input-monitor likewise
//   luna/vocal/1176/input         a plug-in parameter on an insert
//
// The device layer writes verified session controls through the LUNA engine.

import { UanetDevice } from './device.js';
import { SafetyGate } from './gate.js';
import { slugify } from './plugins.js';

export const LUNA_ENGINE_PORT = 4718;

const CH = String.raw`^/sessions/[^/]+/(tracks|buses)/[^/]+`;
const LUNA_ALLOW = [
  new RegExp(`${CH}/controls/solo$`),
  new RegExp(`${CH}/outputs/(main|send_\\d+)/controls/(gain|pan|pan_left|pan_right|mute)$`),
  new RegExp(`${CH}/effects/[^/]+/controls/[^/]+$`),
  new RegExp(String.raw`^/sessions/[^/]+/tracks/[^/]+/(record_enabled|input_monitor)$`),
];

// A LUNA fader (track, bus or send volume) stores the dB it shows as its real_value: "-10.5"
// is -10.5, "-∞" is -144 at normalized 0 (read live, LUNA 2026-11). LUNA does not answer
// get_string_for_normalized_value on mixer controls, so a dB target is written directly.
const FADER = new RegExp(`${CH}/outputs/(main|send_\\d+)/controls/gain$`);
export function lunaRealValue(enginePath) {
  return FADER.test(enginePath) ? { unit: 'dB' } : null;
}

export const LUNA_NEVER = [
  /\/(transport|record|playing|location|looping)(\/|$)/i, /\/(gui|preferences|workspace|presets|plugins)(\/|$)/i,
  /\/(new_|delete|remove|move|import|export|save|close|open)/i, /trim|polarity|invert|latency/i,
];

export function isLunaWritable(path) {
  return LUNA_ALLOW.some((re) => re.test(path));
}

/** Tracks, then buses, of the focused session (or the only open one), named for readable paths. */
export async function discoverSession(s) {
  const root = await s.port.get('/sessions', { flatvalue: true, commands: false });
  const uids = (root?.children || []).map((c) => c.path);
  const uid = uids.includes(root?.properties?.focused_session) ? root.properties.focused_session : uids[0];
  if (!uid) { s.deviceInfo = { session: null }; return []; }
  const sess = await s.port.get(`/sessions/${uid}`, { flatvalue: true, children: false, commands: false, propfilter: 'name' });
  s.deviceInfo = { session: { uid, name: sess?.properties?.name ?? uid, openSessions: uids.length } };
  const taken = new Map();
  const parts = [];
  for (const kind of ['tracks', 'buses']) {
    const list = await s.port.get(`/sessions/${uid}/${kind}`, { levels: 2, flatvalue: true, commands: false, propfilter: 'name,order,track_type,bus_type' });
    const rows = (list?.children || []).map((c) => ({ id: c.path, ...(c.properties || {}) }))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const r of rows) {
      let slug = slugify(r.name) || r.id;
      const n = (taken.get(slug) || 0) + 1;
      taken.set(slug, n);
      if (n > 1) slug = `${slug}-${n}`;
      const path = `/sessions/${uid}/${kind}/${r.id}`;
      parts.push(kind === 'tracks'
        ? { id: slug, name: r.name, path, kind: 'track', folders: ['controls', 'outputs/main/controls'], sends: true,
            props: ['track_type', 'has_preamp', 'input_desc', 'input_node_uid', 'record_enabled', 'input_monitor'],
            switches: [{ id: 'record-arm', name: 'Record Arm', prop: 'record_enabled' }, { id: 'input-monitor', name: 'Input Monitor', prop: 'input_monitor' }] }
        : { id: slug, name: r.name, path, kind: 'bus', folders: ['controls', 'outputs/main/controls'], sends: true, props: ['bus_type'] });
    }
  }
  return parts;
}

export function createLunaDevice({ host = '127.0.0.1', port = LUNA_ENGINE_PORT, readOnly = false, ...rest } = {}) {
  const device = new UanetDevice({
    id: 'luna',
    name: 'LUNA',
    product: 'Universal Audio LUNA',
    url: `ws://${host}:${port}`,
    discoverParts: discoverSession,
    gate: readOnly
      ? new SafetyGate({ describe: 'read-only: LUNA writes are off' })
      : new SafetyGate({
          allow: isLunaWritable,
          never: LUNA_NEVER,
          describe: 'solo; main and send gain, pan and mute; plug-in parameters on inserts; record arm and input monitor. Never transport or recording, creating/deleting/moving tracks, clips or plug-ins, sessions, files, GUI or preferences',
        }),
    realValue: lunaRealValue, // faders: set a dB target as the dB itself (see FADER)
    features: { resetToDefault: true }, // Control.resetToDefault() in the SDK; verified live on a fader
    hideEmptySlots: true,
    switchProps: ['record_enabled', 'input_monitor'],
    pathsFromNames: true, // "Volume", not the engine's `gain`: the path matches what LUNA shows
    idleMs: 10000, // under LUNA's 30 s idle timeout, with no heartbeat
    undo: 'session controls recorded',
    notes: [
      'Parts are the focused session\'s tracks and buses, named by their LUNA names.',
      'Controls follow LUNA\'s own displays; gain reads in dB without a unit ("-3.0").',
      'record-arm is the track\'s record arm; it does not start recording.',
    ],
    ...rest,
  });
  return device;
}
