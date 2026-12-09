// LUNA helpers available in a local studio_run script.
import { DeviceError } from '../devices/errors.js';
import { runSteps, stepGrammar, unmetTarget } from './steps.js';
import { registerStepGrammar } from '../devices/reference.js';
import { sessionSteps } from './luna/session-steps.js';
import { editSteps } from './luna/edit-steps.js';
import { projectSteps } from './luna/project-steps.js';
// reference({ topic: "steps" }) prints the grammar of the verbs registered above, so it is never stale.
registerStepGrammar(stepGrammar);
import { trackSheet } from './luna/track-sheet.js';
import { partNames, spokenCandidates, spokenMatch, systemPart } from './luna/spoken-names.js';
import { createCommands } from './luna/commands.js';

const SET_MAX = 64;

export function scriptGate() {
  return {
    description: 'LUNA engine paths',
    check(enginePath) {
      if (typeof enginePath !== 'string' || !enginePath.startsWith('/')) return { allowed: false, reason: 'not an engine path' };
      if (enginePath.split('/').includes('..')) return { allowed: false, reason: 'path traversal' };
      return { allowed: true };
    },
    assert(enginePath, readablePath = enginePath) {
      const { allowed, reason } = this.check(enginePath);
      if (!allowed) throw new DeviceError('not_allowed', `refusing to write ${readablePath}: ${reason}`);
    },
  };
}

const changed = (c) => c && c.before && c.after && c.before.normalized !== c.after.normalized;
/** What a set value means on a control: a contract method plus its args. */
function intent(value) {
  if (value === null || value === undefined) throw new DeviceError('invalid', 'set needs a value');
  if (typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === 'by') return { method: 'nudge', args: { by: value.by } };
    if (keys.length === 1 && keys[0] === 'step') {
      if (!Number.isInteger(value.step)) throw new DeviceError('invalid', '{ step } takes a whole number of steps');
      return { method: 'step', steps: value.step };
    }
    if (keys.length === 1 && keys[0] === 'normalized') return { method: 'setTo', args: { normalized: value.normalized } };
    if (keys.length === 1 && keys[0] === 'value') return { method: 'setTo', args: { value: value.value } };
    throw new DeviceError('invalid', `set takes a display value, a number, "on"/"off", { by }, { step }, { value } or { normalized }; got ${JSON.stringify(value)}`);
  }
  if (typeof value === 'boolean') return { method: 'switch', on: value };
  if (typeof value === 'string' && /^\s*(on|off)\s*$/i.test(value)) return { method: 'switch', on: /on/i.test(value) };
  if (typeof value === 'string' || typeof value === 'number') return { method: 'setTo', args: { value } };
  throw new DeviceError('invalid', `cannot set to ${JSON.stringify(value)}`);
}

export function createBindings({ studio, scope, actor = null }) {
  const label = actor ? `script by ${actor}` : 'script';
  const target = (path) => {
    if (typeof path !== 'string' || !path.includes('/')) throw new DeviceError('invalid', `set needs a control path like "luna/vocal/volume", got ${JSON.stringify(path)}`);
    const { device, segs } = studio._split(path);
    return { device, segs, path: [device.id, ...segs].join('/') };
  };

  /** One control write through the device layer; the change has before/after for undo. */
  const performWriteControl = async ({ device, segs }, value) => {
    const want = intent(value);
    if (want.method === 'switch') {
      const state = await device.call(segs, 'read');
      const option = (state.options || []).find((o) => o.trim().toLowerCase() === (want.on ? 'on' : 'off'));
      if (option) return device.call(segs, 'setTo', { value: option });
      if (state.on === undefined) throw new DeviceError('invalid', `${state.path} is not a two-state control; set it to one of its values`);
      if (state.on === want.on) return { path: state.path, method: 'setTo', before: { display: state.display, normalized: state.normalized }, after: { display: state.display, normalized: state.normalized }, reached: true, unchanged: true, device: device.id };
      return device.call(segs, 'toggle');
    }
    if (want.method === 'step') {
      const state = await device.call(segs, 'read');
      if (state.options || state.route === 'midi') return device.call(segs, 'nudge', { by: want.steps });
      if (Number.isInteger(state.steps) && state.steps > 1 && typeof state.normalized === 'number') {
        const top = state.steps - 1;
        const i = Math.min(top, Math.max(0, Math.round(state.normalized * top) + want.steps));
        return device.call(segs, 'setTo', { normalized: i / top });
      }
      throw new DeviceError('invalid', `${state.path} has no steps; use { by } with display units`);
    }
    return device.call(segs, want.method, want.args);
  };

  // Preserve grouped undo below: Studio.call would record/strip recovery data itself.
  const writeControl = async (target, value) => {
    try {
      const change = await performWriteControl(target, value);
      studio.notifyDeviceResult(target.device.id, change);
      return change;
    } catch (error) {
      if (error?.detail?.outcome !== 'not_applied') {
        studio.notifyDeviceChange({ deviceId: target.device.id, confirmed: false });
      }
      throw error;
    }
  };

  const record = (changes) => {
    const moved = changes.filter(changed);
    if (moved.length) studio._record({ actor: label, label: `${label}: set ${moved.map((c) => c.path).join(', ')}`, changes: moved });
  };

  async function set(pathOrMap, value) {
    if (typeof pathOrMap === 'string') {
      const t = target(pathOrMap);
      const change = await writeControl(t, value);
      record([change]);
      if (change?.reached === false || unmetTarget(value, change?.after)) {
        const landed = change?.after?.display ?? null;
        return { ...change, status: 'failed', reached: false, requested: value, landed,
          error: { code: 'not_reached', message: change?.note || `requested ${JSON.stringify(value)}, but the control shows ${JSON.stringify(landed)}` } };
      }
      return change;
    }
    if (!pathOrMap || typeof pathOrMap !== 'object' || Array.isArray(pathOrMap)) throw new DeviceError('invalid', 'set takes (path, value) or { path: value, ... }');
    const entries = Object.entries(pathOrMap);
    if (entries.length === 0 || entries.length > SET_MAX) throw new DeviceError('invalid', `set takes 1 to ${SET_MAX} paths at once`);
    const planned = entries.map(([p, v]) => ({ t: target(p), value: v }));
    const results = [];
    const run = async ({ t, value: v }) => {
      try {
        results.push({ ok: true, t, change: await writeControl(t, v) });
      } catch (e) {
        const detail = {
          ...(e.detail?.request ? { request: e.detail.request } : {}),
          ...(e.detail?.reason === 'unsupported_mapping' ? Object.fromEntries(
            ['reason', 'effect', 'mappingFailure', 'samples', 'samplesTruncated', 'normalized_available', 'normalizedRange']
              .filter(key => e.detail[key] !== undefined).map(key => [key, e.detail[key]])) : {}),
        };
        results.push({ ok: false, t, error: { code: e.code || 'internal', message: e.message,
          ...(Object.keys(detail).length ? { detail } : {}) } });
      }
    };
    await Promise.all(planned.map(run));
    record(results.filter((r) => r.ok).map((r) => r.change));
    const order = new Map(planned.map((p, i) => [p.t, i]));
    results.sort((a, b) => order.get(a.t) - order.get(b.t));
    // Keep every returned receipt for recovery; unmet targets also appear in failed.
    const changes = [];
    const failed = [];
    for (const r of results) {
      if (!r.ok) {
        failed.push({ path: r.t.path, error: r.error });
        continue;
      }
      const changeIndex = changes.length;
      changes.push(r.change);
      const requested = planned.find((p) => p.t === r.t)?.value;
      if (r.change?.reached === false || unmetTarget(requested, r.change?.after)) {
        const landed = r.change?.after?.display ?? null;
        failed.push({ path: r.t.path, changeIndex, requested, landed,
          error: { code: 'not_reached', message: r.change?.note || `requested ${JSON.stringify(requested)}, but the control shows ${JSON.stringify(landed)}` } });
      }
    }
    return { complete: !failed.length, changes, failed };
  }

  const describe = (path = '', options = {}) => studio.browse({ path, ...(options?.range === true ? { range: true } : {}) });
  const devices = async () => (await studio.browse({ path: '' })).devices;
  const call = (path, method, args = {}) => studio.call({ path, method, args }, { actor: label });

  // ---- steps (src/script/steps.js) ------------------------------------------------------------

  const readControl = (path) => { const { device, segs } = target(path); return device.call(segs, 'read'); };
  const controlRange = (path) => { const { device, segs } = target(path); return device.call(segs, 'range'); };
  const lunaDevice = () => {
    const device = studio.device('luna');
    if (!device) throw new DeviceError('unavailable', 'no LUNA device on this connector');
    return device;
  };
  /** The tracks and buses a musician can name: everything but LUNA's click, count-in and cue buses. */
  const namedParts = async () => (await lunaDevice().listParts()).filter((p) => (p.kind === 'track' || p.kind === 'bus') && !systemPart(p));
  /** "Vox BV", luna/vox-bv, vox-bv or a uid, as something the LUNA helpers take (a uid or the name). */
  const resolveTrack = async (token) => {
    const seg = token.startsWith('luna/') ? token.slice(5) : token;
    if (seg.includes('/')) throw new DeviceError('invalid', `${token} is a control path; name a track, e.g. "Vox BV" or luna/vox-bv`);
    const parts = (await lunaDevice().listParts()).filter((p) => p.kind === 'track' || p.kind === 'bus');
    const named = parts.filter((p) => p.name.toLowerCase() === seg.toLowerCase());
    const part = (named.length === 1 ? named[0] : parts.find((p) => p.id === seg)) ?? (named.length ? null : spokenMatch(seg, parts.filter((p) => !systemPart(p))));
    return part ? part.path.split('/').pop() : token;
  };
  /**
   * A track token as a step wrote it, rewritten to the track's uid when it is a spoken name for
   * exactly one track or bus ("lead vocal" for Vox Lead). Exact names, paths and uids pass through
   * untouched, and so does anything that matches nothing: the step's own error then says what exists.
   */
  const spokenTrack = async (token) => {
    if (typeof token !== 'string' || !token.trim()) return token;
    const seg = token.startsWith('luna/') ? token.slice(5) : token;
    if (seg.includes('/')) return token;
    let parts;
    try { parts = await namedParts(); } catch { return token; }
    if (parts.some((p) => p.id === seg || p.path.split('/').pop() === seg)) return token;
    const part = spokenMatch(seg, parts);
    return part ? part.path.split('/').pop() : token;
  };
  /** "tracks: Drums, Bass DI; buses: Plate", for a not-found error; '' when LUNA cannot be listed. */
  const trackNames = async () => {
    try { return partNames(await namedParts()); } catch { return ''; }
  };
  /** The names of every track or bus a spoken name fits when it fits several ("backing vocal" -> BV Hi, BV Mid, BV Low). */
  const trackCandidates = async (name) => {
    try { return spokenCandidates(name, await namedParts()).map((p) => p.name); } catch { return []; }
  };
  /** Readable id -> name ("vox-lead" -> "Vox Lead"), for the plain account of what changed. */
  const trackLabels = async () => {
    try { return new Map((await lunaDevice().listParts()).filter((p) => p.kind === 'track' || p.kind === 'bus').map((p) => [p.id, p.name])); } catch { return new Map(); }
  };
  /**
   * A LUNA path whose track is named the way a person says it, rewritten to the track's readable id:
   * "Bass/mute" or luna/bass/mute -> luna/bass-di/mute when exactly one track or bus is named Bass,
   * or has Bass as a word or the start of its name. Paths that
   * already name a track are left alone; anything unresolved is returned unchanged, so the step's
   * own not-found error still lists what exists.
   */
  const lunaPath = async (path) => {
    const m = /^(luna\/)?([^/]+)(\/.+)?$/i.exec(String(path));
    if (!m || (!m[1] && studio.device(m[2]))) return path;
    let parts;
    try { parts = (await lunaDevice().listParts()).filter((p) => p.kind === 'track' || p.kind === 'bus'); } catch { return path; }
    const slug = (p) => p.id; // the readable id paths use (bass-di), not the engine node
    if (!m[3]) {
      // A whole track or bus (read-automation "lead vocal"): only a spoken name is rewritten; exact
      // names, paths and uids are the step's own to resolve.
      const spoken = parts.some((p) => slug(p) === m[2] || p.path.split('/').pop() === m[2]) ? null : spokenMatch(m[2], parts.filter((p) => !systemPart(p)));
      return spoken ? `luna/${slug(spoken)}` : path;
    }
    if (parts.some((p) => slug(p) === m[2])) return m[1] ? path : `luna/${m[2]}${m[3]}`;
    const q = m[2].toLowerCase().replace(/[-_]+/g, ' ').trim();
    const exact = parts.filter((p) => p.name.toLowerCase() === q);
    const loose = exact.length ? exact : parts.filter((p) => { const n = p.name.toLowerCase(); return n.startsWith(q) || n.split(/\s+/).includes(q); });
    if (loose.length === 1) return `luna/${slug(loose[0])}${m[3]}`;
    // "lead vocal/pan" for Vox Lead: whole words in any order, studio shorthand folded.
    const spoken = exact.length ? null : spokenMatch(q, parts.filter((p) => !systemPart(p)));
    return spoken ? `luna/${slug(spoken)}${m[3]}` : path;
  };
  const session = sessionSteps(async () => (await ctx()).session(), { describe });
  const edit = editSteps(async () => (await ctx()).session(), { describe });
  const project = projectSteps({ session: async () => (await ctx()).session(), client: async () => (await api()).adapter.client });
  const steps = (list) => runSteps(list, {
    ...session, ...edit, ...project, set, read: readControl, resetControl: (path) => call(path, 'resetToDefault'), range: controlRange, describe, resolveTrack, lunaPath, spokenTrack, trackNames, trackCandidates, trackLabels,
    forgetParts: async () => { const d = studio.device('luna'); if (d) await d.forgetParts(); },
    add: lunaMethod('add'), plugin: lunaMethod('plugin'), plugins: lunaMethod('plugins'), presets: lunaMethod('presets'), resolvePlugin: lunaMethod('resolvePlugin'), removePlugin: lunaMethod('removePlugin'), newTrack: lunaMethod('newTrack'),
    play: lunaMethod('play'), stop: lunaMethod('stop'), record: lunaMethod('record'), locate: lunaMethod('locate'),
  });
  const engine = createCommands({ raw: async () => (await api()).adapter.client.raw, session: async () => (await ctx()).session() });
  const sheet = async () => trackSheet({ describe, session: async () => (await ctx()).session(), forgetParts: () => lunaDevice().forgetParts() });

  const api = async () => (await scope.luna()).api;
  const ctx = async () => { await scope.luna(); return scope.lunaContext; };
  const lunaMethod = (name) => async (...a) => (await api())[name](...a);
  const contextMethod = (name) => async (...a) => (await ctx())[name](...a);
  const studioBinding = Object.freeze({
    set, describe, devices, call, steps, sheet,
    commands: (search) => engine.commands(search),
    do: (command, args, options) => engine.do(command, args, options),
    add: lunaMethod('add'),
    plugin: lunaMethod('plugin'),
    tracks: lunaMethod('tracks'),
    plugins: lunaMethod('plugins'),
    resolvePlugin: lunaMethod('resolvePlugin'),
    presets: lunaMethod('presets'),
    newTrack: lunaMethod('newTrack'),
    removePlugin: lunaMethod('removePlugin'),
    play: lunaMethod('play'),
    stop: lunaMethod('stop'),
    record: lunaMethod('record'),
    locate: lunaMethod('locate'),
  });

  const contextBinding = Object.freeze({
    session: contextMethod('session'),
    tracks: contextMethod('tracks'),
    trackSnapshot: contextMethod('trackSnapshot'),
    selectedTrack: contextMethod('selectedTrack'),
    countIn: contextMethod('countIn'),
    track: contextMethod('track'),
    bus: contextMethod('bus'),
    effect: contextMethod('effect'),
    control: contextMethod('control'),
    midi: contextMethod('midi'),
    describe: contextMethod('describe'),
    assertCurrent: contextMethod('assertCurrent'),
    assertWritable: contextMethod('assertWritable'),
    /** The object must come from this script's context. */
    ref(object) {
      if (!scope.lunaContext) throw new DeviceError('invalid', 'unbound_target: Resolve this object through context.track/effect/control first');
      return scope.lunaContext.ref(object);
    },
  });

  return { studio: studioBinding, context: contextBinding };
}
