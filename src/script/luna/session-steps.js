// Session-level LUNA steps for studio.steps (src/script/steps.js): buses, routing, sends, loop,
// tempo, key, time signature, markers, rename, bypass, duplicate and automation (volume, pan, send levels and
// plug-in controls). Read each change back from LUNA before reporting that it applied.

import { Luna } from '../../sdk.js';
import { writeParameterAutomation } from './parameter-automation.js';
import { laneTarget, lanePath, LANE_PATHS } from './automation-lanes.js';
import { ActionError, requireCondition } from './errors.js';
import { readInsertionControls } from './insertion-controls.js';
import { bypassedFrom } from '../../devices/plugin-bypass.js';

const folded = (v) => String(v ?? '').trim().toLocaleLowerCase('en-US');
const slug = (v) => folded(v).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');

function one(items, kind, query) {
  if (items.length === 1) return items[0];
  throw new ActionError(items.length ? `ambiguous_${kind}` : `unknown_${kind}`, items.length
    ? `${items.length} ${kind}s match ${JSON.stringify(query)}: ${items.map((x) => x.name.value).join(', ')}`
    : `No ${kind} matches ${JSON.stringify(query)}`);
}

/** A track by uid, exact name (any case) or readable slug. */
export function findTrack(s, query) {
  const q = String(query).replace(/^luna\//, '');
  const items = s.tracks.items;
  const byId = items.filter((t) => t.id === q);
  if (byId.length) return byId[0];
  const named = items.filter((t) => folded(t.name.value) === folded(q));
  return one(named.length ? named : items.filter((t) => slug(t.name.value) === q), 'track', query);
}

/** An aux bus or the main output, by uid, name or slug; cue buses are never targets. */
export function findBus(s, query) {
  const q = String(query).replace(/^luna\//, '');
  const items = s.buses.items.filter((b) => b.busType.value === 'aux' || b.busType.value === 'master');
  const byId = items.filter((b) => b.id === q);
  if (byId.length) return byId[0];
  if (['master', 'main', 'main-output'].includes(folded(q))) return one(items.filter((b) => b.busType.value === 'master'), 'bus', query);
  const named = items.filter((b) => folded(b.name.value) === folded(q));
  return one(named.length ? named : items.filter((b) => slug(b.name.value) === q), 'bus', query);
}

/** A track, else an aux bus or the main output; an ambiguous track name is not retried as a bus. */
export function findChannel(s, query) {
  try { return findTrack(s, query); } catch (e) { if (!/^unknown_/.test(e?.reason || e?.code || '')) throw e; }
  return findBus(s, query);
}

/** Resolve a verified plug-in receipt by UID across insert-capable channels, never by a new name. */
export function channelForPlugin(s, receipt) {
  const channel = s.tracks.items.find((x) => x.id === receipt.trackUid)
    ?? s.buses.items.find((x) => x.id === receipt.trackUid && ['aux', 'master'].includes(x.busType.value));
  requireCondition(channel, 'stale_plugin', "The plug-in's track or bus is gone");
  return channel;
}

const dB = (display) => {
  const t = String(display ?? '').trim();
  if (/^-(inf|∞)/i.test(t)) return -Infinity;
  const m = /^([+-]?\d+(?:\.\d+)?)/.exec(t);
  return m ? Number(m[1]) : NaN;
};

// Major keys by sharps (+) and flats (-); a minor key is the relative major's count.
const MAJOR = { c: 0, g: 1, d: 2, a: 3, e: 4, b: 5, 'f#': 6, 'c#': 7, f: -1, bb: -2, eb: -3, ab: -4, db: -5, gb: -6, cb: -7 };
const MINOR = { a: 0, e: 1, b: 2, 'f#': 3, 'c#': 4, 'g#': 5, 'd#': 6, 'a#': 7, d: -1, g: -2, c: -3, f: -4, bb: -5, eb: -6, ab: -7 };

/** The key as LUNA stores it: { sharpsAndFlats, isMinor }, from "Bb", "Bb major", "C# minor", "Ebm". */
export function keySignature(text) {
  const m = /^\s*([a-g])\s*(#|b|♯|♭|sharp|flat)?\s*(major|maj|minor|min|m)?\s*$/i.exec(text);
  if (!m) return null;
  const acc = !m[2] ? '' : /#|♯|sharp/i.test(m[2]) ? '#' : 'b';
  const tonic = m[1].toLowerCase() + acc;
  const minor = !!m[3] && /^m(in(or)?)?$/i.test(m[3]);
  const sf = (minor ? MINOR : MAJOR)[tonic];
  return sf === undefined ? null : { sharpsAndFlats: sf, isMinor: minor };
}

export function sessionSteps(session, { describe } = {}) {
  /** The focused session, refusing a read-only one or one that is recording. */
  const writable = async () => {
    const s = await session();
    await s.transport.reload({ flatvalue: true, children: false, commands: false });
    requireCondition(s.transport.recordEnabled.value === false && s.transport.punchedIn.value === false, 'session_busy', 'Session is recording; this change waits until it stops');
    return s;
  };
  const channels = async (s) => { await s.tracks.reload(); await s.buses.reload(); };

  return {
    async newBus(name, format = 'stereo') {
      const s = await writable();
      await channels(s);
      const before = new Set(s.buses.items.map((b) => b.id));
      const made = await s.newBus({ name, stemFormat: format });
      await s.buses.reload();
      const bus = s.buses.items.find((b) => b.id === made?.id) ?? one(s.buses.items.filter((b) => !before.has(b.id)), 'bus', name);
      await bus.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(typeof bus.name.value === 'string', 'unverified_command', `New bus ${bus.id} has no readable name; inspect the session`);
      return { status: 'applied', uid: bus.id, name: bus.name.value, ...(bus.name.value !== name ? { nameAdjusted: true } : {}), verification: 'independent_readback' };
    },

    /** A track's main output to one bus, replacing where it went before; with `also`, added to them. */
    async route(trackQuery, busQuery, { also = false } = {}) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery); const bus = findBus(s, busQuery);
      await t.outputs.load();
      const out = t.outputs.byId('main');
      requireCondition(out, 'unknown_output', `${t.name.value} has no main output`);
      const read = async () => { await out.reload({ levels: 3, flatvalue: true, commands: false }); return (out.destinations.value || []).map((d) => d.busUid); };
      const before = await read();
      if (also) {
        if (before.includes(bus.id)) return { status: 'already', track: t.name.value, bus: bus.name.value, destinations: before.length };
        await out.assign(bus.id);
        const after = await read();
        requireCondition(after.includes(bus.id) && after.length === before.length + 1, 'unverified_write', `${t.name.value} output reads ${after.length} destinations after adding ${bus.name.value}; inspect the session`);
        return { status: 'applied', track: t.name.value, bus: bus.name.value, added: true, destinations: after.length, verification: 'independent_readback' };
      }
      if (before.length === 1 && before[0] === bus.id) return { status: 'already', track: t.name.value, bus: bus.name.value };
      await out.retarget(bus.id);
      const after = await read();
      requireCondition(after.length === 1 && after[0] === bus.id, 'unverified_write', `${t.name.value} output reads ${JSON.stringify(after)} after routing to ${bus.name.value}; inspect the session`);
      return { status: 'applied', track: t.name.value, bus: bus.name.value, verification: 'independent_readback' };
    },

    /** A send from a track to a bus at a level: reuses a send already on that bus, else the first free one. */
    async send(trackQuery, busQuery, level) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery); const bus = findBus(s, busQuery);
      const want = dB(level);
      requireCondition(Number.isFinite(want) && want >= -96 && want <= 12, 'invalid_value', `send level must be -96 to +12 dB, got ${JSON.stringify(level)}`);
      await t.outputs.load();
      const sends = t.outputs.items.filter((o) => /^send_\d+$/.test(o.id));
      for (const o of sends) await o.reload({ levels: 3, flatvalue: true, commands: false });
      const dests = (o) => (o.destinations.value || []).map((d) => d.busUid);
      let send = sends.find((o) => dests(o).includes(bus.id));
      const routed = !send;
      if (!send) {
        send = sends.find((o) => dests(o).length === 0);
        requireCondition(send, 'no_free_send', `${t.name.value} has no free send`);
        await send.retarget(bus.id);
        await send.reload({ levels: 3, flatvalue: true, commands: false });
        requireCondition(dests(send).length === 1 && dests(send)[0] === bus.id, 'unverified_write', `${send.id} does not read as routed to ${bus.name.value}; inspect the session`);
      }
      await send.controls.reload();
      const gain = send.gain;
      await gain.reload({ flatvalue: true, children: false, commands: false });
      const before = gain.display.value;
      if (Math.abs(dB(before) - want) > 0.06) {
        // The real view takes dB directly; homing on normalized positions lands on nearby steps.
        await gain.real.set(want);
        await gain.reload({ flatvalue: true, children: false, commands: false });
      }
      const after = gain.display.value;
      requireCondition(Math.abs(dB(after) - want) <= 0.06, 'unverified_write', `${send.id} level reads ${after}, not ${want} dB`);
      return { status: !routed && before === after ? 'already' : 'applied', track: t.name.value, bus: bus.name.value, send: send.id, ...(routed ? { routed: true } : {}), before, level: after, verification: 'independent_readback' };
    },

    async loop(fromBar, toBar) {
      const s = await writable();
      await s.musical.ready();
      const tl = s.musical.timeline;
      const a = tl.tickAtBar(fromBar); const b = tl.tickAtBar(toBar);
      requireCondition(Number.isSafeInteger(a) && Number.isSafeInteger(b) && a < b, 'invalid_range', `loop needs a start bar before the end bar, got ${fromBar} to ${toBar}`);
      const t = s.transport;
      const reached = () => t.loopStart.value === a && t.loopStop.value === b && t.looping.value === true;
      if (reached()) return { status: 'already', fromBar, toBar };
      await t.setLoop(a, b);
      if (t.looping.value !== true) await t.looping.set(true);
      await t.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(reached(), 'unverified_write', `loop reads ${t.loopStart.value}..${t.loopStop.value}, looping ${t.looping.value}; inspect the session`);
      return { status: 'applied', fromBar, toBar, looping: true, verification: 'independent_readback' };
    },

    async loopOff() {
      const s = await writable();
      const t = s.transport;
      await t.reload({ flatvalue: true, children: false, commands: false });
      if (t.looping.value === false) return { status: 'already', looping: false };
      await t.looping.set(false);
      await t.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(t.looping.value === false, 'unverified_write', 'looping still reads on');
      return { status: 'applied', looping: false, verification: 'independent_readback' };
    },

    /**
     * The song's tempo (bar 1; later tempo changes are kept), or a tempo change at a bar, verified
     * at that bar and at bar 1. LUNA 3.1.1's set_tempo at a tick has failed with database_error in
     * testing (SDK bug report item 5); when it does, the step fails and says so.
     */
    async tempo(bpm, bar = 1) {
      const s = await writable();
      await s.musical.ready();
      if (bar > 1) {
        const tl = s.musical.timeline;
        const tick = tl.tickAtBar(bar);
        requireCondition(Number.isSafeInteger(tick), 'invalid_position', `bar ${bar} is not in the session`);
        const before = { atBar: s.musical.tempoAt(tick), atOne: s.musical.tempoAt(0) };
        if (before.atBar === bpm && s.musical.tempoEventAt(tick)?.tick?.value === tick) return { status: 'already', bpm, bar };
        await s.musical.setTempo(bpm, tick);
        await s.musical.tempoMap.reload();
        const after = { atBar: s.musical.tempoAt(tick), atOne: s.musical.tempoAt(0) };
        requireCondition(after.atOne === before.atOne, 'unverified_write', `the tempo at bar 1 changed from ${before.atOne} to ${after.atOne}; a change at bar ${bar} was asked. Inspect the session`);
        requireCondition(after.atBar === bpm, 'unverified_write', `the tempo at bar ${bar} reads ${after.atBar} after setting ${bpm}`);
        return { status: 'applied', before: before.atBar, bpm, from: `bar ${bar}`, atBarOne: after.atOne, verification: 'independent_readback' };
      }
      const event = s.musical.tempoEventAt(0);
      requireCondition(event, 'no_tempo_event', 'The session has no tempo event at bar 1');
      await event.reload({ flatvalue: true, children: false, commands: false });
      const before = event.tempo.value;
      if (before === bpm) return { status: 'already', bpm };
      await event.tempo.set(bpm);
      await event.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(event.tempo.value === bpm, 'unverified_write', `tempo reads ${event.tempo.value} after setting ${bpm}`);
      return { status: 'applied', before, bpm: event.tempo.value, from: 'bar 1', verification: 'independent_readback' };
    },

    async key(text) {
      const want = keySignature(text);
      requireCondition(want, 'invalid_value', `can't read the key ${JSON.stringify(text)}; say e.g. "Bb major" or "C# minor"`);
      const s = await writable();
      await s.musical.ready();
      const list = s.musical.keySignatures;
      const at0 = () => list.items.find((k) => k.tick.value === 0);
      const cur = at0();
      if (cur && cur.sharpsAndFlats.value === want.sharpsAndFlats && cur.isMinor.value === want.isMinor) return { status: 'already', key: text };
      await s.musical.setKeySignature(want.sharpsAndFlats, want.isMinor, 0);
      await list.reload();
      const after = at0();
      requireCondition(after && after.sharpsAndFlats.value === want.sharpsAndFlats && after.isMinor.value === want.isMinor, 'unverified_write', `the key at bar 1 does not read as ${text}; inspect the session`);
      return { status: 'applied', key: text, ...want, verification: 'independent_readback' };
    },

    async timeSignature(numerator, denominator, bar = 1) {
      const s = await writable();
      await s.musical.ready();
      const list = s.musical.timeSignatures;
      const atBar = () => list.items.find((x) => x.bar.value === bar);
      const cur = atBar();
      if (cur && cur.numerator.value === numerator && cur.denominator.value === denominator) return { status: 'already', signature: `${numerator}/${denominator}`, bar };
      await s.musical.setTimeSignature(numerator, denominator, bar);
      await list.reload();
      const after = atBar();
      requireCondition(after && after.numerator.value === numerator && after.denominator.value === denominator, 'unverified_write', `bar ${bar} does not read as ${numerator}/${denominator}; inspect the session`);
      return { status: 'applied', signature: `${numerator}/${denominator}`, bar, verification: 'independent_readback' };
    },

    async marker(name, bar) {
      const s = await writable();
      await s.musical.ready();
      const tick = s.musical.timeline.tickAtBar(bar);
      requireCondition(Number.isSafeInteger(tick), 'invalid_position', `bar ${bar} is not in the session`);
      await s.markers.reload();
      if (s.markers.items.some((m) => folded(m.name.value) === folded(name) && m.location.value === tick)) return { status: 'already', name, bar };
      await s.addMarker(tick, name);
      await s.markers.reload();
      requireCondition(s.markers.items.some((m) => m.name.value === name && m.location.value === tick), 'unverified_command', `marker ${name} at bar ${bar} is not in the marker list; inspect the session`);
      return { status: 'applied', name, bar, verification: 'independent_readback' };
    },

    /** A marker's position as a tick, for locate. */
    async markerTick(name) {
      const s = await session();
      await s.markers.reload();
      const m = one(s.markers.items.filter((x) => folded(x.name.value) === folded(name)), 'marker', name);
      return { tick: m.location.value, name: m.name.value };
    },

    async rename(trackQuery, name) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery);
      const before = t.name.value;
      if (before === name) return { status: 'already', name };
      await t.name.set(name);
      await t.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(t.name.value === name, 'unverified_write', `track reads ${JSON.stringify(t.name.value)} after renaming to ${JSON.stringify(name)}`);
      return { status: 'applied', before, name: t.name.value, uid: t.id, verification: 'independent_readback' };
    },

    /**
     * Duplicate a track, with its plug-ins and sends (and its clips only when includeContent), named
     * as asked or as LUNA names it with the trailing space trimmed. LUNA 3.1.1 answers null to the
     * duplicate (SDK bug report, items 2 and 4), so the copy is found by what is new in the track list.
     */
    async duplicate(trackQuery, name, includeContent = false) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery);
      const before = new Set(s.tracks.items.map((x) => x.id));
      const reply = await t.duplicate({ includeContent });
      await s.tracks.reload();
      const fresh = s.tracks.items.filter((x) => !before.has(x.id));
      requireCondition(fresh.length === 1, 'unverified_command', fresh.length
        ? `${fresh.length} new tracks appeared after duplicating ${t.name.value}; inspect the session`
        : `No new track appeared after duplicating ${t.name.value}; inspect the session`);
      const copy = fresh[0];
      await copy.reload({ flatvalue: true, children: false, commands: false });
      const lunaName = copy.name.value;
      const want = name ?? String(lunaName ?? '').trim();
      if (want && copy.name.value !== want) {
        await copy.name.set(want);
        await copy.reload({ flatvalue: true, children: false, commands: false });
        requireCondition(copy.name.value === want, 'unverified_write', `the copy reads ${JSON.stringify(copy.name.value)} after renaming to ${JSON.stringify(want)}`);
      }
      await t.loadStrip(); await copy.loadStrip();
      const plugins = (ch) => ch.effects.items.filter((e) => e.pluginId.value).map((e) => e.pluginId.value);
      const src = plugins(t); const dst = plugins(copy);
      requireCondition(dst.join('|') === src.join('|'), 'unverified_command', `${copy.name.value} carries plug-ins [${dst.join(', ')}] but ${t.name.value} has [${src.join(', ')}]; inspect the session`);
      return {
        status: 'applied', source: t.name.value, uid: copy.id, name: copy.name.value, plugins: dst.length, includeContent,
        ...(lunaName !== copy.name.value ? { lunaName } : {}),
        ...(reply === null || reply === undefined ? { note: 'LUNA returned no reply for the duplicate; the copy was found by comparing the track list' } : {}),
        verification: 'independent_readback',
      };
    },

    /**
     * Automation on a track or bus: volume and send levels in dB (-inf allowed), pan as LUNA shows it
     * (30L, C, 15R), or a plug-in control's display values (parameter-automation.js), at bars,
     * replacing any breakpoints already in that bar range. Every breakpoint is read back. The channel
     * is put in Read when its automation is off, since a lane that does not play back is not a fade.
     */
    async automate(pathQuery, points) {
      const plugin = /^luna\/([^/]+)\/[^/]+\/[^/]+$/.exec(String(pathQuery));
      if (plugin) {
        requireCondition(typeof describe === 'function', 'unsupported', 'Plug-in path discovery is unavailable');
        const s = await writable();
        await s.musical.ready();
        await channels(s);
        const ch = findChannel(s, plugin[1]);
        const node = await describe(pathQuery);
        requireCondition(node.kind === 'control' && node.enginePath?.startsWith(`${ch.path}/effects/`),
          'unknown_control', 'The requested path is not a plug-in control on this session channel');
        const control = new Luna.Control(s.client, node.enginePath);
        await control.reload({ flatvalue: true, children: false, commands: false });
        return writeParameterAutomation({ control, channel: ch, points,
          tickAtBar: (bar) => s.musical.timeline.tickAtBar(bar),
          format: (position) => s.client.raw.post(`${control.path}/get_string_for_normalized_value`, position),
          assertActive: async () => {
            const active = await writable();
            requireCondition(active.path === s.path, 'stale_session', 'Focused session changed; no automation was changed');
            const fresh = await describe(pathQuery);
            requireCondition(fresh.enginePath === node.enginePath, 'stale_control', 'Plug-in target changed; no automation was changed');
          },
        });
      }
      requireCondition(lanePath(pathQuery), 'unsupported', `automate takes ${LANE_PATHS}, not ${JSON.stringify(pathQuery)}`);
      requireCondition(Array.isArray(points) && points.length, 'invalid_value', 'automate needs at least one point');
      const s = await writable();
      await s.musical.ready();
      await channels(s);
      const { ch, lane, label, codec: codecOf } = await laneTarget(s, pathQuery, { findChannel, describe });
      // The codec (for pan, LUNA's pan scale) is settled before anything is written.
      const codec = await codecOf();
      const tl = s.musical.timeline;
      const pts = points.map((p) => ({ bar: p.bar, tick: tl.tickAtBar(p.bar), value: codec.encode(p.value) }));
      for (const p of pts) requireCondition(Number.isSafeInteger(p.tick), 'invalid_position', `bar ${p.bar} is not in the session`);
      const ticks = pts.map((p) => p.tick);
      // The SDK waits for an exact match; LUNA may store a value re-quantized by the control's taper,
      // so its timeout is not the verdict: the readback below, with the control's own tolerance, is.
      try { await lane.insert(pts.map(({ tick, value }) => ({ tick, value })), { startTick: Math.min(...ticks), stopTick: Math.max(...ticks) }); } catch (e) { if (e?.code !== 'no_effect') throw e; }
      await lane.load();
      const have = lane.breakpoints;
      const missing = pts.filter((p) => !have.some((b) => b.tick === p.tick && codec.near(b.value, p.value)));
      if (missing.length) {
        const found = await Promise.all(missing.map(async (p) => { const b = have.find((x) => x.tick === p.tick); return `bar ${p.bar}: ${b ? await codec.show(b.value) : 'nothing'}`; }));
        throw new ActionError('unverified_write', `breakpoints at bar ${missing.map((p) => p.bar).join(', ')} did not read back on ${ch.name.value} ${label} (the lane shows ${found.join(', ')}); inspect the session`, 'unknown');
      }
      await ch.reload({ flatvalue: true, children: false, commands: false });
      let mode = ch.automationMode.value;
      let modeSet = false;
      if (!mode || mode === 'off') {
        requireCondition(typeof ch.setAutomationMode === 'function', 'unverified_write', `${ch.name.value} automation is off and cannot be switched to Read here; the breakpoints are written but will not play`);
        await ch.setAutomationMode('read');
        await ch.reload({ flatvalue: true, children: false, commands: false });
        mode = ch.automationMode.value;
        requireCondition(mode && mode !== 'off', 'unverified_write', `${ch.name.value} automation mode still reads off after setting Read; the breakpoints are written but will not play`);
        modeSet = true;
      }
      return {
        status: 'applied', channel: ch.name.value, control: label,
        points: pts.map((p) => ({ bar: p.bar, [codec.field]: codec.receipt(p.value) })),
        replaced: `bars ${Math.min(...pts.map((p) => p.bar))} to ${Math.max(...pts.map((p) => p.bar))}`,
        automationMode: mode, ...(modeSet ? { modeSet: true } : {}), inLane: have.length,
        ...(codec.scale ? { laneScale: codec.scale } : {}),
        verification: 'independent_readback',
      };
    },

    /** Insert a plug-in on a bus (the master or an aux), appended after its last plug-in. */
    async insertOnBus(busQuery, plugin) {
      const s = await writable();
      await channels(s);
      const bus = findBus(s, busQuery);
      await bus.loadStrip();
      const before = new Set(bus.effects.items.filter((e) => e.pluginId.value).map((e) => e.id));
      const slot = await bus.insert(plugin.id);
      await bus.loadStrip();
      const loaded = bus.effects.items.find((e) => e.id === slot?.id) ?? bus.effects.items.find((e) => e.pluginId.value === plugin.id && !before.has(e.id));
      requireCondition(loaded && loaded.pluginId.value === plugin.id, 'unverified_command', `${plugin.name} is not in ${bus.name.value}'s inserts after loading; inspect the session`);
      await loaded.waitForPlugin(15000, plugin.id);
      requireCondition(!loaded.pluginError.value && !loaded.pluginLicenseError.value, 'plugin_unavailable', `${plugin.name} loaded on ${bus.name.value} with an error: ${loaded.pluginError.value || loaded.pluginLicenseError.value}`);
      return { status: 'applied', bus: bus.name.value, busUid: bus.id, slotId: loaded.id, pluginId: plugin.id, pluginName: plugin.name, instanceId: loaded.instanceId.value, ...await readInsertionControls(loaded), verification: 'independent_readback' };
    },

    /** True when the name is a bus (aux or master) and not a track. */
    async isBus(query) {
      const s = await session();
      await channels(s);
      try { findTrack(s, query); return false; } catch {}
      try { findBus(s, query); return true; } catch { return false; }
    },

    /** Bypass (true) or un-bypass (false) the plug-in in a slot, given its verified receipt. */
    async bypass(receipt, bypassed) {
      const s = await writable();
      await channels(s);
      const t = channelForPlugin(s, receipt);
      await t.loadStrip();
      const slot = t.effects.byId(receipt.slotId);
      requireCondition(slot && slot.pluginId.value === receipt.pluginId, 'stale_plugin', 'The plug-in moved; rediscover it');
      // Read the plug-in's own bypass control by what it means, not slot.in (bypassedFrom says
      // why); setIn(false) turns a UA plug-in's power Off (0). The Track Sheet reads it the same way.
      const read = async () => {
        await slot.reload({ flatvalue: true, children: false, commands: false });
        await slot.controls.reload();
        const c = slot.bypass;
        requireCondition(c, 'unreadable_bypass', `${receipt.pluginName} has no bypass control`);
        await c.reload({ flatvalue: true, children: false, commands: false });
        const v = c.real.value;
        requireCondition(typeof v === 'number' || typeof v === 'boolean', 'unreadable_bypass', `${receipt.pluginName} bypass control is unreadable`);
        return bypassedFrom(slot.bypassControl.value ?? '', v === true || v === 1);
      };
      const before = await read();
      if (before === bypassed) return { status: 'already', plugin: receipt.pluginName, track: receipt.trackName, bypassed };
      await slot.setIn(!bypassed);
      const after = await read();
      requireCondition(after === bypassed, 'unverified_write', `${receipt.pluginName} reads ${after ? 'bypassed' : 'in'} after the change`);
      return { status: 'applied', plugin: receipt.pluginName, track: receipt.trackName, bypassed: after, verification: 'independent_readback' };
    },
  };
}
