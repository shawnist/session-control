// Low-level LUNA adapter for the studio helpers.

import { Luna } from '../../sdk.js';
import { ActionError, requireCondition } from './errors.js';
import { normalizedAcceptance, validateNormalizedTolerance } from './verified-port.js';

// ---- track roles (src/track-scope.ts) ----------------------------------------------------------

/** Native SDK track_type, never a display-name heuristic. */
export function trackRole(type) {
  if (type === 'click' || type === 'count_in') return type;
  return typeof type === 'string' && ['audio', 'instrument', 'midi_matrix', 'bus', 'multi_output', 'video'].includes(type) ? 'user' : 'unknown';
}
export const isSystemTrack = (type) => ['click', 'count_in'].includes(trackRole(type));

/** System tracks never count toward an ordinary selection. A missing identity is stale. */
export function userTrackSelection(tracks, selected) {
  // LUNA (and the SDK MockEngine) report an empty selection as null; treat it as none selected.
  if (selected === null || selected === undefined) return [];
  requireCondition(Array.isArray(selected) && selected.every((id) => typeof id === 'string'), 'invalid_selection', 'Native track selection is unavailable or malformed');
  const byId = new Map(tracks.map((track) => [track.uid, track]));
  return [...new Set(selected)].filter((id) => {
    const track = byId.get(id);
    requireCondition(track, 'stale_selection', 'A selected track is no longer available; refresh context');
    requireCondition(trackRole(track.type) !== 'unknown', 'unknown_track_role', 'Selected track role is unknown; name an explicit target');
    return !isSystemTrack(track.type);
  });
}

// ---- preset library (src/preset-library.ts) ----------------------------------------------------

export const PRESET_LIBRARY_LIMIT = 4096;
/** Validate the SDK's documented /presets/query columnar reply before calling it a library. */
export function decodePresetLibrary(reply) {
  const results = reply && typeof reply === 'object' ? reply.results : undefined;
  requireCondition(results && typeof results === 'object' && !Array.isArray(results), 'invalid_preset_library', 'Preset query returned no columnar results');
  const r = results, count = r.num_rows;
  requireCondition(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0, 'invalid_preset_library', 'Preset query returned an invalid row count');
  requireCondition(count <= PRESET_LIBRARY_LIMIT, 'preset_library_too_large', 'Preset library exceeds 4096 matches; narrow the search instead of treating a partial list as complete');
  for (const column of ['uid', 'name', 'factory', 'favorite']) {
    requireCondition((count === 0 && r[column] === undefined) || (Array.isArray(r[column]) && r[column].length === count),
      'invalid_preset_library', `Preset query returned a malformed ${column} column`);
  }
  const seen = new Set();
  return Array.from({ length: count }, (_, i) => {
    const uid = r.uid[i], name = r.name[i];
    requireCondition(typeof uid === 'string' && uid.trim().length > 0 && uid.length <= 200
      && typeof name === 'string' && name.trim().length > 0 && name.length <= 1000 && !seen.has(uid),
    'invalid_preset_library', 'Preset row has missing, duplicate or oversized identity/name');
    const boolean = (key) => {
      const value = r[key][i];
      requireCondition(value === true || value === false || value === 0 || value === 1, 'invalid_preset_library', `Preset query returned an invalid ${key} value`);
      return value === true || value === 1;
    };
    seen.add(uid);
    return { uid, name, factory: boolean('factory'), favorite: boolean('favorite') };
  });
}

// ---- the adapter (src/sdk-adapter.ts) ----------------------------------------------------------

export const sameSession = (a, b) => a.uid === b.uid && a.packageUid === b.packageUid && a.epoch === b.epoch;

const text = (value) => (typeof value === 'string' && value.length > 0 ? value : null);
const numeric = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const real = (value) => (typeof value === 'boolean' ? value : numeric(value));
const closeEnough = (a, b) => (typeof b === 'boolean' ? a === b : typeof a === 'number' && Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-6));
// ParameterInfo.discrete maps unknown metadata to false; keep the raw evidence for tolerance decisions.
const parameterEvidence = new WeakMap();

function wireNode(value) {
  requireCondition(value !== null && typeof value === 'object', 'invalid_engine_reply', 'LUNA returned no node');
  requireCondition(value.properties === undefined || (value.properties !== null && typeof value.properties === 'object' && !Array.isArray(value.properties)), 'invalid_engine_reply', 'LUNA returned malformed properties');
  requireCondition(value.children === undefined || Array.isArray(value.children), 'invalid_engine_reply', 'LUNA returned malformed children');
  return { ...value, properties: value.properties ?? {} };
}
function childName(node) {
  if (node === null || typeof node !== 'object') return null;
  return text(node.path)?.split('/').filter(Boolean).at(-1) ?? null;
}
export function parameter(node, id) {
  const p = node.properties;
  if (p.initialized !== true) return undefined;
  const uid = text(p.uid);
  requireCondition(uid, 'invalid_parameter', 'A live parameter has no UID');
  const controlType = typeof p.control_type === 'string' && p.control_type.trim().length > 0 ? p.control_type : undefined;
  const numSteps = typeof p.num_steps === 'number' && Number.isInteger(p.num_steps) && p.num_steps >= 0 ? p.num_steps : undefined;
  const result = {
    id, uid, name: text(p.name) ?? id, automatable: p.automatable === true, discrete: p.discrete === true,
    normalized: numeric(p.normalized_value), real: real(p.real_value), native: numeric(p.value), display: typeof p.string_value === 'string' ? p.string_value : '',
    labels: Array.isArray(p.string_values) ? p.string_values.map((v) => (typeof v === 'string' ? v : '')) : [],
    // Preserve indices; unusable entries make the entire mapping unavailable.
    realValues: Array.isArray(p.real_values) && p.real_values.every((v) => typeof v === 'boolean' || numeric(v) !== null) ? p.real_values : [],
    initialized: true, ...(controlType === undefined ? {} : { controlType }), ...(numSteps === undefined ? {} : { numSteps }),
  };
  parameterEvidence.set(result, Object.freeze({
    ...(result.normalized === null ? {} : { normalizedValue: result.normalized }),
    ...(controlType === undefined ? {} : { controlType }), ...(numSteps === undefined ? {} : { numSteps }),
    ...(typeof p.discrete === 'boolean' ? { discrete: p.discrete } : {}), initialized: true,
  }));
  return result;
}
function slotMetadata(p, trackUid, slotId) {
  requireCondition('plugin_id' in p && 'external_sdk_instance_id' in p, 'unknown_slot', 'Engine did not return the requested effect slot');
  const pluginId = text(p.plugin_id); const instanceId = numeric(p.external_sdk_instance_id);
  const pluginError = text(p.plugin_error); const licenseError = text(p.plugin_license_error);
  return { trackUid, slotId, pluginId, instanceId, name: text(p.plugin_name) ?? pluginId ?? '',
    loaded: Boolean(pluginId && instanceId !== null && !pluginError && !licenseError),
    presetUid: text(p.preset_uid), presetName: text(p.preset_name), presetDirty: typeof p.preset_uid_dirty === 'boolean' ? p.preset_uid_dirty : null,
    pluginError, licenseError, parameters: [] };
}

export class SdkLunaAdapter {
  constructor(client, options = {}) {
    this.client = client;
    this.epoch = 0;
    this.sessionKey = '';
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 5000;
    requireCondition(Number.isFinite(this.verifyTimeoutMs) && this.verifyTimeoutMs > 0, 'invalid_options', 'Verification timeout must be positive');
    this.normalizedTolerance = validateNormalizedTolerance(options.normalizedTolerance);
    this.offStatus = client.raw.onStatus(() => { this.epoch++; });
    this.offSessions = client.raw.subscribe('/sessions', (event) => {
      if (event.path === '/sessions/focused_session' || (event.operation && /^\/sessions\/[^/]+$/.test(event.path))) this.epoch++;
    });
  }

  async close() {
    this.offStatus(); this.offSessions(); await this.client.close();
  }

  async get(path, children = false) {
    return wireNode(await this.client.raw.get(path, { children, ...(children ? { levels: 2 } : {}), commands: false, flatvalue: true }));
  }

  async current() {
    requireCondition(this.client.connected, 'disconnected', 'LUNA connection is not live');
    await this.client.sessions.ready();
    const root = await this.get('/sessions', true);
    const ids = (root.children ?? []).map(childName).filter((id) => id !== null);
    const focused = text(root.properties.focused_session);
    const uid = focused && ids.includes(focused) ? focused : ids.length === 1 ? ids[0] : undefined;
    requireCondition(uid, 'no_session', 'No unambiguous focused session is open');
    await this.client.sessions.items.reload();
    const session = this.client.sessions.items.byId(uid);
    requireCondition(session, 'stale_session', 'Session changed while reading');
    await session.ready();
    const properties = (await this.get(session.path)).properties;
    requireCondition(properties.loaded === true, 'session_loading', 'Session has not finished loading');
    const packageUid = text(properties.session_package_uid);
    const key = JSON.stringify([uid, packageUid]);
    if (key !== this.sessionKey) { this.sessionKey = key; this.epoch++; }
    return { session, properties, token: { uid, packageUid, epoch: this.epoch } };
  }

  async guard(token, mutating = false) {
    const current = await this.current();
    requireCondition(sameSession(token, current.token), 'stale_session', 'Session or connection changed since inspection');
    if (mutating) {
      const p = current.properties;
      requireCondition(p.read_only === false && p.record_enabled === false && p.punched_in === false,
        'session_busy', 'Session must be writable and not recording; unknown state is refused');
    }
    return current.session;
  }

  async inspect() {
    const { session, properties, token } = await this.current();
    await session.tracks.reload();
    const tracks = [];
    for (const track of session.tracksInOrder) {
      const p = (await this.get(track.path)).properties;
      if (isSystemTrack(p.track_type)) continue;
      await track.effects.reload();
      const slots = [];
      for (const slot of track.effects.items) slots.push(await this.snapshotSlot(track.id, slot));
      tracks.push({ uid: track.id, name: text(p.name) ?? track.id, type: text(p.track_type) ?? 'unknown', slots });
    }
    const context = (await this.get(`${session.path}/contexts/main`)).properties;
    const knownTracks = new Set(tracks.map((t) => t.uid));
    const selectedTrackUids = Array.isArray(context.selection_tracks)
      ? context.selection_tracks.filter((uid) => typeof uid === 'string' && knownTracks.has(uid)) : [];
    const lastSelected = text(context.last_selected_track);
    const focusedTrackUid = lastSelected && knownTracks.has(lastSelected) ? lastSelected
      : selectedTrackUids.length === 1 ? selectedTrackUids[0] : null;
    requireCondition(this.epoch === token.epoch, 'stale_session', 'Session changed during inspection');
    return { token, name: text(properties.name) ?? session.uid,
      recording: properties.record_enabled !== false || properties.punched_in !== false,
      readOnly: properties.read_only !== false, tracks, selectedTrackUids, focusedTrackUid };
  }

  /** Fresh identity and insert metadata, without walking unrelated chains or controls. */
  async inspectTrack(nameOrUid) {
    requireCondition(typeof nameOrUid === 'string' && nameOrUid.trim().length > 0, 'invalid_query', 'Track must be a nonempty name or UID');
    const query = nameOrUid.trim(); const folded = query.toLocaleLowerCase('en-US');
    const { session, properties, token } = await this.current();
    const root = await this.get(`${session.path}/tracks`, true);
    const tracks = (root.children ?? []).map((raw) => {
      const uid = childName(raw); const p = wireNode(raw).properties;
      requireCondition(uid, 'invalid_engine_reply', 'Track has no UID');
      return { uid, name: text(p.name) ?? uid, type: text(p.track_type) ?? 'unknown', stemFormat: text(p.stem_format), kind: 'tracks' };
    }); // Explicit name/UID resolution may intentionally address a system track.
    const byUid = tracks.filter((track) => track.uid === query);
    let matches = byUid.length ? byUid : tracks.filter((track) => track.name.trim().toLocaleLowerCase('en-US') === folded);
    if (!matches.length) {
      // A bus carries inserts like a track: aux buses and the main output answer by uid, exact
      // name, readable path (luna/gated-verb) or "master". Cue buses never do.
      const slugOf = (v) => String(v).trim().toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
      const q = query.replace(/^luna\//, '');
      const busRoot = await this.get(`${session.path}/buses`, true);
      const buses = (busRoot.children ?? []).map((raw) => {
        const uid = childName(raw); const p = wireNode(raw).properties;
        requireCondition(uid, 'invalid_engine_reply', 'Bus has no UID');
        return { uid, name: text(p.name) ?? uid, type: `${text(p.bus_type) ?? 'unknown'} bus`, stemFormat: text(p.stem_format), kind: 'buses', busType: text(p.bus_type) };
      }).filter((b) => b.busType === 'aux' || b.busType === 'master');
      const busByUid = buses.filter((b) => b.uid === q);
      matches = busByUid.length ? busByUid
        : ['master', 'main', 'main-output', 'main output'].includes(q.toLocaleLowerCase('en-US')) ? buses.filter((b) => b.busType === 'master')
          : buses.filter((b) => b.name.trim().toLocaleLowerCase('en-US') === q.toLocaleLowerCase('en-US'));
      if (!matches.length) matches = buses.filter((b) => slugOf(b.name) === slugOf(q));
    }
    requireCondition(matches.length > 0, 'unknown_track', `No track or bus matches ${JSON.stringify(query)}`);
    requireCondition(matches.length === 1, 'ambiguous_track', `Ambiguous track ${JSON.stringify(query)}; candidates: ${JSON.stringify(matches.map(({ uid, name, type }) => ({ uid, name, type })))}`);
    const { kind, busType: _busType, ...track } = matches[0];
    const effects = await this.get(`${session.path}/${kind}/${track.uid}/effects`, true);
    const slots = (effects.children ?? []).map((raw) => {
      const id = childName(raw);
      requireCondition(id, 'invalid_engine_reply', 'Effect slot has no ID');
      return slotMetadata(wireNode(raw).properties, track.uid, id);
    });
    requireCondition(this.epoch === token.epoch, 'stale_session', 'Session changed during inspection');
    return { token, name: text(properties.name) ?? session.uid,
      recording: properties.record_enabled !== false || properties.punched_in !== false,
      readOnly: properties.read_only !== false, tracks: [{ ...track, slots }] };
  }

  async catalog() {
    const root = await this.get('/plugins', true);
    return (root.children ?? []).map((raw) => {
      const node = wireNode(raw); const id = childName(raw);
      requireCondition(id, 'invalid_engine_reply', 'Plugin has no ID');
      const p = node.properties;
      const manifest = p.manifest !== null && typeof p.manifest === 'object' ? p.manifest : {};
      const nativeType = text(p.effect_type), manifestType = text(manifest.effect_type);
      return { id, name: text(p.name) ?? id, installed: p.installed === true,
        authorized: p.authorized === true || p.authorized === false || p.authorized === null ? p.authorized : undefined,
        categories: Array.isArray(manifest.categories) ? manifest.categories.filter((v) => typeof v === 'string') : [],
        ...(text(manifest.manufacturer) ? { manufacturer: manifest.manufacturer } : {}),
        ...(Array.isArray(manifest.short_names) && manifest.short_names.some((v) => typeof v === 'string' && v) ? { shortNames: manifest.short_names.filter((v) => typeof v === 'string' && v) } : {}),
        // Native metadata is canonical; conflicting declarations cannot establish compatibility.
        effectType: nativeType && manifestType && nativeType !== manifestType ? null : nativeType ?? manifestType };
    });
  }

  async presets(pluginId, search) {
    requireCondition(typeof pluginId === 'string' && pluginId.trim().length > 0 && pluginId.length <= 200
      && (search === undefined || (typeof search === 'string' && search.trim().length > 0 && search.length <= 200)),
    'invalid_query', 'Use a catalog plugin ID and optional bounded preset search');
    // Same query documented by SDK Presets.query; validate its raw envelope.
    try {
      return decodePresetLibrary(await this.client.raw.post('/presets/query', {
        plugin_id: pluginId, ...(search === undefined ? {} : { search }), limit: PRESET_LIBRARY_LIMIT + 1,
      }));
    } catch (error) {
      if (error instanceof Luna.Error) throw new ActionError(error.code, error.message);
      throw error;
    }
  }

  /** The SDK track or bus carrying an address; uids are unique across both. */
  async channelById(session, uid) {
    await session.tracks.reload();
    const track = session.tracks.items.find((t) => t.id === uid);
    if (track) return track;
    await session.buses.reload();
    return session.buses.items.find((b) => b.id === uid);
  }

  async slotModel(token, address, mutating = false) {
    const session = await this.guard(token, mutating);
    const track = await this.channelById(session, address.trackUid);
    requireCondition(track, 'unknown_track', 'Target track or bus is gone');
    await track.effects.reload();
    const slot = track.effects.byId(address.slotId);
    requireCondition(slot, 'unknown_slot', 'Target slot is gone');
    return slot;
  }

  async snapshotSlot(trackUid, slot) {
    const p = (await this.get(slot.path)).properties;
    const snapshot = { ...slotMetadata(p, trackUid, slot.id), enginePath: slot.path };
    if (snapshot.pluginId && snapshot.instanceId !== null) {
      const controls = await this.get(`${slot.path}/controls`, true);
      for (const raw of controls.children ?? []) {
        const id = childName(raw); if (!id) continue;
        const info = parameter(wireNode(raw), id); if (info) snapshot.parameters.push(info);
      }
    }
    return snapshot;
  }

  async readSlot(token, address) {
    return this.snapshotSlot(address.trackUid, await this.slotModel(token, address));
  }

  checkIdentity(slot, target) {
    requireCondition(slot.loaded && slot.pluginId === target.pluginId && slot.instanceId === target.instanceId, 'stale_plugin', 'Plugin instance changed or is no longer usable');
  }

  checkErrors(slot) {
    if (slot.pluginError || slot.licenseError) throw new ActionError('plugin_error', slot.pluginError ?? slot.licenseError);
  }

  /** Only refresh GETs are repeated. A mutation is never retried. */
  async verified(read, predicate, label) {
    let result = await read();
    if (predicate(result)) return result;
    let error;
    let done = false;
    await Luna.settle(() => done, label, { timeoutMs: this.verifyTimeoutMs, refresh: async () => {
      try { result = await read(); done = predicate(result); } catch (cause) { error = cause; done = true; }
    } });
    if (error) throw error;
    return result;
  }

  async mutation(write, verify) {
    try { await write(); return await verify(); } catch (error) {
      const code = error instanceof ActionError ? error.reason : typeof error?.code === 'string' ? error.code : 'unverified_mutation';
      const message = error instanceof ActionError ? error.message.slice(error.reason.length + 2) : error instanceof Error ? error.message : 'Mutation outcome is unknown';
      throw new ActionError(code, message, 'unknown');
    }
  }

  async append(token, address, pluginId, presetUid) {
    requireCondition(/^effect_\d+$/.test(address.slotId), 'invalid_slot', 'Only ordinary effect slots can be appended');
    const slot = await this.slotModel(token, address, true);
    const before = await this.snapshotSlot(address.trackUid, slot);
    requireCondition(!before.pluginId, 'slot_occupied', 'Append refuses to replace a plugin');
    const session = await this.guard(token, true);
    const track = await this.channelById(session, address.trackUid);
    requireCondition(track, 'unknown_track', 'Target track or bus is gone');
    const effectRoot = await this.get(`${track.path}/effects`, true);
    const laterOccupied = (effectRoot.children ?? []).some((raw) => {
      const id = childName(raw);
      return id && /^effect_\d+$/.test(id) && Number(id.slice(7)) >= Number(address.slotId.slice(7)) && text(wireNode(raw).properties.plugin_id);
    });
    requireCondition(!laterOccupied, 'chain_changed', 'Chain changed; requested slot is no longer a trailing append');
    const catalog = await this.catalog();
    const plugin = catalog.find((p) => p.id === pluginId);
    requireCondition(plugin?.installed && (plugin.authorized === true || plugin.authorized === null), 'plugin_unavailable', 'Plugin is not installed or authorized');
    if (presetUid) requireCondition((await this.presets(pluginId)).some((p) => p.uid === presetUid), 'unknown_preset', 'Preset is not available for this plugin');
    // Revalidate after potentially slow discovery; no transaction spans plugin instantiation.
    await this.guard(token, true);
    requireCondition(!(await this.snapshotSlot(address.trackUid, slot)).pluginId, 'slot_occupied', 'Append target became occupied');
    return this.loadPlugin(token, address, slot, plugin, presetUid);
  }

  async loadInstrument(token, address, pluginId, presetUid) {
    requireCondition(address.slotId === 'instrument', 'invalid_slot', 'Instrument loading requires the dedicated instrument slot');
    await this.emptyInstrumentSlot(token, address);
    const plugin = (await this.catalog()).find((item) => item.id === pluginId);
    requireCondition(plugin?.installed && (plugin.authorized === true || plugin.authorized === null), 'plugin_unavailable', 'Plugin is not installed or authorized');
    requireCondition(plugin.effectType === 'instrument', 'incompatible_plugin',
      'Instrument loading requires a known catalog effect_type of instrument; categories alone do not establish compatibility');
    if (presetUid) requireCondition((await this.presets(pluginId)).some((preset) => preset.uid === presetUid), 'unknown_preset', 'Preset is not available for this plugin');
    // Resolve the current slot again after discovery; do not retain an old model or overwrite a new occupant.
    const slot = await this.emptyInstrumentSlot(token, address);
    return this.loadPlugin(token, address, slot, plugin, presetUid);
  }

  async emptyInstrumentSlot(token, address) {
    const slot = await this.slotModel(token, address, true);
    const properties = (await this.get(slot.path)).properties;
    slotMetadata(properties, address.trackUid, slot.id);
    requireCondition(properties.plugin_id === null || properties.plugin_id === '', 'slot_occupied', 'Instrument loading refuses to replace a plugin or assume an unknown slot is empty');
    requireCondition(this.epoch === token.epoch, 'stale_session', 'Session or connection changed while checking the instrument slot');
    return slot;
  }

  async loadPlugin(token, address, slot, plugin, presetUid) {
    return this.mutation(() => slot.setPlugin(plugin.id, { wait: false, pluginName: plugin.name }), async () => {
      const loaded = await this.verified(() => this.readSlot(token, address), (s) => {
        this.checkErrors(s);
        return s.loaded && s.pluginId === plugin.id;
      }, 'load plugin');
      // LUNA 3.1 ignores preset_uid in set_inserts. Its preset loader needs an existing effect
      // UID, so recall only after the instance has actually loaded (the preset workaround).
      if (presetUid) return this.recallPreset(token, { ...address, pluginId: plugin.id, instanceId: loaded.instanceId }, presetUid);
      return loaded;
    });
  }

  async recallPreset(token, target, presetUid) {
    requireCondition((await this.presets(target.pluginId)).some((p) => p.uid === presetUid), 'unknown_preset', 'Preset is not available for this plugin');
    const slot = await this.slotModel(token, target, true);
    this.checkIdentity(await this.snapshotSlot(target.trackUid, slot), target);
    const properties = (await this.get(slot.path)).properties;
    requireCondition(text(properties.plugin_id) === target.pluginId && numeric(properties.external_sdk_instance_id) === target.instanceId,
      'stale_plugin', 'Plugin instance changed before preset recall');
    const effectUid = text(properties.uid);
    requireCondition(effectUid, 'invalid_engine_reply', 'Effect has no UID for preset recall');
    return this.mutation(() => this.client.raw.post(`/presets/plugins/${encodeURIComponent(target.pluginId)}/load`, {
      uid: effectUid, session_uid: token.uid, preset_uid: presetUid,
    }), () => this.verified(() => this.readSlot(token, target), (s) => {
      this.checkErrors(s);
      return s.loaded && s.pluginId === target.pluginId && s.presetUid === presetUid && s.presetDirty === false;
    }, 'recall preset identity'));
  }

  async writeParameter(token, target, write) {
    const slot = await this.slotModel(token, target, true);
    await slot.controls.reload();
    const snapshot = await this.snapshotSlot(target.trackUid, slot);
    this.checkIdentity(snapshot, target);
    const info = snapshot.parameters.find((p) => p.id === write.parameterId && p.uid === write.parameterUid);
    const control = slot.params.find((p) => p.id === write.parameterId);
    requireCondition(info && control, 'stale_parameter', 'Target live parameter changed');
    requireCondition(typeof write.value.value === 'boolean' || Number.isFinite(write.value.value), 'invalid_value', 'Parameter value is not finite');
    if (write.value.kind === 'normalized') requireCondition(write.value.value >= 0 && write.value.value <= 1, 'invalid_value', 'Normalized value must be 0..1');
    return this.mutation(() => (write.value.kind === 'normalized' ? control.normalized.set(write.value.value) : control.real.set(write.value.value)), async () => {
      let acceptance;
      const observed = await this.verified(async () => {
        const refreshed = await this.readSlot(token, target);
        this.checkIdentity(refreshed, target);
        const found = refreshed.parameters.find((p) => p.id === write.parameterId && p.uid === write.parameterUid);
        requireCondition(found, 'stale_parameter', 'Parameter disappeared while verifying');
        return found;
      }, (found) => {
        acceptance = undefined;
        if (closeEnough(write.value.kind === 'normalized' ? found.normalized : found.real, write.value.value)) return true;
        if (write.value.kind === 'normalized') acceptance = normalizedAcceptance(write.value.value, parameterEvidence.get(info) ?? {}, parameterEvidence.get(found) ?? {}, this.normalizedTolerance);
        return acceptance !== undefined;
      }, 'set parameter');
      return acceptance ? { ...observed, acceptance } : observed;
    });
  }
}
