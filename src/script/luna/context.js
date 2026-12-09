// Request-scoped discovery and lookup for LUNA objects.

import { requireCondition } from './errors.js';
import { isReference, referenceObject } from './references.js';
import { readMidiSnapshot } from './midi.js';
import { isSystemTrack, trackRole, userTrackSelection } from './adapter.js';
import { keepLoopOnSeek } from './loop-safe.js';

/** LUNA's UI documents 1, 2 or 4 count-in bars; the SDK exposes only the enable boolean. */
export const COUNT_IN_CAPABILITY = Object.freeze({
  documentedUnits: 'bars', documentedBarChoices: [1, 2, 4],
  sdkEnableProperty: 'count_in_enabled', sdkLengthControl: 'unmapped',
  sdkLengthUnits: null, sdkLengthRange: null, canSetLength: false,
  reason: 'The installed SDK has no typed count-in length property. Native path, units and range require nonmutating metadata verification; no transport or session workaround is used.',
});

const text = (value) => (typeof value === 'string' && value.length > 0 ? value : undefined);
const folded = (value) => value.trim().toLocaleLowerCase('en-US');
function nodeReply(value) {
  requireCondition(value !== null && typeof value === 'object' && !Array.isArray(value), 'invalid_engine_reply', 'LUNA returned no node');
  requireCondition(value.properties === undefined || (value.properties !== null && typeof value.properties === 'object' && !Array.isArray(value.properties)),
    'invalid_engine_reply', 'LUNA returned malformed properties');
  requireCondition(value.children === undefined || Array.isArray(value.children), 'invalid_engine_reply', 'LUNA returned malformed children');
  return { properties: value.properties ?? {}, ...(value.children ? { children: value.children } : {}) };
}
function childId(value) {
  return value !== null && typeof value === 'object' ? text(value.path)?.split('/').filter(Boolean).at(-1) : undefined;
}

export class ScriptContext {
  constructor(client, references) {
    this.client = client;
    this.generation = 0;
    this.pin = undefined;
    this.trackPins = new Map();
    this.references = references;
    this.objects = new Map();
    this.referencePins = new Map();
    this.disposed = false;
    this.offStatus = client.raw.onStatus(() => { this.generation++; });
    this.offSessions = client.raw.subscribe('/sessions', (event) => {
      if (event.path === '/sessions/focused_session'
        || (this.pin && event.path === `/sessions/${this.pin.uid}/session_package_uid`)
        || (event.operation && this.pin && event.path === `/sessions/${this.pin.uid}`)) this.generation++;
    });
  }

  get pinned() { return this.pin !== undefined; }

  /** Exactly the focused, loaded SDK session. Never falls back to a first session. */
  async session() { return (await this.current()).session; }

  /** Fresh visible SDK tracks, in engine order. */
  async tracks(options = {}) {
    requireCondition(options && typeof options === 'object' && Object.keys(options).every((k) => k === 'includeSystem')
      && (options.includeSystem === undefined || typeof options.includeSystem === 'boolean'), 'invalid_options', 'Use includeSystem: boolean');
    const { session } = await this.current();
    const tracks = await this.freshTracks(session, options.includeSystem === true);
    for (const track of tracks) this.checkTrackUid(track);
    await this.assertCurrent();
    for (const track of tracks) this.remember(this.binding(track), false);
    return tracks;
  }

  /** Plain listing and selection. System click/count-in tracks are opt-in. */
  async trackSnapshot(options = {}) {
    requireCondition(options && typeof options === 'object' && Object.keys(options).every((k) => k === 'includeSystem')
      && (options.includeSystem === undefined || typeof options.includeSystem === 'boolean'), 'invalid_options', 'Use includeSystem: boolean');
    const s = await this.session();
    const all = await this.tracks({ includeSystem: true });
    const rows = all.map((t) => ({ uid: t.id, name: t.name.value ?? t.id, type: t.trackType.value ?? 'unknown', role: trackRole(t.trackType.value), ref: this.ref(t) }));
    const native = (await this.get(s.context.path)).properties;
    const selectedTrackUids = userTrackSelection(rows, native.selection_tracks);
    const focused = rows.find((t) => t.uid === native.last_selected_track && t.role === 'user');
    await this.assertCurrent();
    return { session: { uid: s.uid, packageUid: this.pin.packageUid }, name: s.name.value,
      tracks: rows.filter((t) => options.includeSystem === true || !isSystemTrack(t.type)),
      systemTrackCount: rows.filter((t) => isSystemTrack(t.type)).length,
      selectedTrackUids, focusedTrackUid: focused?.uid ?? null };
  }

  /** Exactly one fresh ordinary native selection, with no focus/first-track fallback. */
  async selectedTrack() {
    const snapshot = await this.trackSnapshot();
    requireCondition(snapshot.selectedTrackUids.length === 1, 'ambiguous_selection',
      'Select exactly one native user track or supply an unambiguous track name; system tracks and focus are not implicit targets');
    const track = await this.track(snapshot.selectedTrackUids[0]);
    requireCondition(trackRole(track.trackType.value) === 'user', 'stale_track', 'Selected track role changed; refresh context');
    return track;
  }

  /** Read state and report the SDK boundary. Never enables count-in or starts transport. */
  async countIn() {
    const { properties } = await this.current();
    return { ...COUNT_IN_CAPABILITY, enabled: typeof properties.count_in_enabled === 'boolean' ? properties.count_in_enabled : null, currentBars: null, changed: false };
  }

  /** Exact UID or unique trimmed/case-insensitive name (never fuzzy), or a track reference. */
  async track(nameOrUid) {
    requireCondition(typeof nameOrUid === 'string' && nameOrUid.trim().length > 0, 'invalid_query', 'Track must be a nonempty name or UID');
    const query = nameOrUid.trim();
    if (isReference(query)) return this.resolveReference(this.references.lookup(query, 'track'));
    const { session } = await this.current();
    const visible = await this.freshTracks(session, true);
    const byUid = visible.filter((track) => track.id === query);
    let matches = byUid.length ? byUid : visible.filter((track) => typeof track.name.value === 'string' && folded(track.name.value) === folded(query));
    // A bus is a channel like a track for inserts, sends and controls: an aux bus or the main
    // output answers here too, by uid, exact name, readable path (luna/gated-verb) or "master".
    // Tracks win; an ambiguous track name is not retried as a bus.
    if (!matches.length) matches = await this.busesMatching(session, query);
    requireCondition(matches.length > 0, 'unknown_track', `No track or bus matches ${JSON.stringify(query)}`);
    requireCondition(matches.length === 1, 'ambiguous_track', `Ambiguous track ${JSON.stringify(query)}; candidates: ${JSON.stringify(matches.map((track) => ({
      ...this.references.describe(this.binding(track)), position: visible.indexOf(track) + 1,
    })))}`);
    return this.adopt(session, matches[0], query, byUid.length > 0);
  }

  /** An aux bus or the main output only, by uid, exact name, readable path (luna/plate) or "master". */
  async bus(nameOrPath) {
    requireCondition(typeof nameOrPath === 'string' && nameOrPath.trim().length > 0, 'invalid_query', 'Bus must be a nonempty name, path or UID');
    const query = nameOrPath.trim();
    const { session } = await this.current();
    const matches = await this.busesMatching(session, query);
    requireCondition(matches.length > 0, 'unknown_bus', `No aux bus or main output matches ${JSON.stringify(query)}`);
    requireCondition(matches.length === 1, 'ambiguous_bus', `Ambiguous bus ${JSON.stringify(query)}; candidates: ${JSON.stringify(matches.map((b) => ({ uid: b.id, name: b.name.value, busType: b.busType.value })))}`);
    return this.adopt(session, matches[0], query, matches[0].id === query);
  }

  /** Pin a resolved channel for this request: identity checked, refreshed, remembered as a reference. */
  async adopt(session, track, query, byUid) {
    this.checkTrackUid(track);
    const prior = this.trackPins.get(track.id);
    requireCondition(!prior || prior === track, 'stale_track', 'A previously resolved track or bus was removed or replaced');
    // Explicit refreshes: another request may already have populated this client's SDK objects.
    await Promise.all([track.reload({ flatvalue: true, commands: false }), track.main?.controls.reload()]);
    this.checkTrackUid(track);
    const stillMatches = byUid || (typeof track.name.value === 'string' && folded(track.name.value) === folded(query))
      || (track.busType !== undefined && (await this.busesMatching(session, query)).includes(track));
    requireCondition(stillMatches, 'stale_track', 'Track was renamed while resolving the requested name');
    this.trackPins.set(track.id, track);
    this.remember(this.binding(track));
    await this.assertCurrent();
    return track;
  }

  /** An existing loaded plug-in by effect reference, or by track and catalog name/plugin ID/slot ID. */
  async effect(trackOrReference, plugin) {
    if (plugin === undefined) {
      requireCondition(typeof trackOrReference === 'string' && isReference(trackOrReference), 'invalid_query', 'Use an effect reference, or a track plus plugin name');
      return this.resolveReference(this.references.lookup(trackOrReference, 'effect'));
    }
    const track = typeof trackOrReference === 'string' ? await this.track(trackOrReference)
      : await this.resolveReference(this.objectBinding(trackOrReference, 'track'));
    const query = this.query(plugin);
    if (isReference(query)) {
      const binding = this.references.lookup(query, 'effect');
      requireCondition(binding.track.object === track, 'reference_parent_mismatch', 'Effect reference belongs to another track');
      return this.resolveReference(binding);
    }
    await track.effects.reload();
    const catalog = await this.get('/plugins', true);
    const names = new Map();
    for (const raw of catalog.children ?? []) {
      const pid = childId(raw); const properties = nodeReply(raw).properties;
      if (pid && text(properties.name)) names.set(pid, properties.name);
    }
    const slots = track.effects.items.filter((effect) => effect.loaded.value === true && effect.pluginId.value && !effect.pluginLicenseError.value);
    const exact = slots.filter((effect) => effect.id === query || effect.pluginId.value === query || folded(names.get(effect.pluginId.value) ?? '') === folded(query));
    const compact = (name) => folded(name).replace(/[^\p{L}\p{N}]/gu, '');
    const key = compact(query);
    const matches = exact.length ? exact : slots.filter((effect) => key && compact(names.get(effect.pluginId.value) ?? '').includes(key));
    const choices = matches.map((effect) => this.references.bind(this.pin.session, this.pin.packageUid, track, effect, undefined, names.get(effect.pluginId.value)));
    requireCondition(matches.length > 0, 'unknown_effect', `No loaded plugin matches ${JSON.stringify(query)} on this track`);
    requireCondition(matches.length === 1, 'ambiguous_effect', `Ambiguous plugin ${JSON.stringify(query)}; candidates: ${JSON.stringify(choices.map((binding) => this.references.describe(binding)))}`);
    const effect = matches[0];
    await Promise.all([effect.reload({ flatvalue: true, commands: false }), effect.controls.reload()]);
    this.remember(choices[0]);
    await this.assertCurrent();
    return effect;
  }

  /** A control reference, or an exact parameter name/ID on a plug-in or track (strip and main output). */
  async control(parent, name) {
    if (name === undefined) {
      requireCondition(typeof parent === 'string' && isReference(parent), 'invalid_query', 'Use a control reference, or a track/plugin plus control name');
      return this.resolveReference(this.references.lookup(parent, 'control'));
    }
    const owner = typeof parent === 'string'
      ? isReference(parent) ? await this.resolveReference(this.references.lookup(parent)) : await this.track(parent)
      : await this.resolveReference(this.objectBinding(parent));
    const ownerBinding = this.objectBinding(owner);
    requireCondition(ownerBinding.kind !== 'control', 'reference_kind_mismatch', 'A control cannot own another control');
    const query = this.query(name);
    if (isReference(query)) {
      const binding = this.references.lookup(query, 'control');
      requireCondition(binding.track.object === ownerBinding.track.object && binding.effect?.object === ownerBinding.effect?.object,
        'reference_parent_mismatch', 'Control reference belongs to another target');
      return this.resolveReference(binding);
    }
    const { track, effect } = ownerBinding;
    let controls;
    if (effect) { await effect.object.controls.reload(); controls = effect.object.params; } else {
      await Promise.all([track.object.controls.reload(), track.object.main.controls.reload()]);
      controls = [...track.object.controls.items, ...track.object.main.controls.items];
    }
    const byId = controls.filter((control) => control.id === query);
    const matches = byId.length ? byId : controls.filter((control) => typeof control.name.value === 'string' && folded(control.name.value) === folded(query));
    const choices = matches.map((control) => this.references.bind(this.pin.session, this.pin.packageUid, track.object, effect?.object, control, effect?.name));
    requireCondition(matches.length > 0, 'unknown_control', `No control matches ${JSON.stringify(query)} on this target`);
    requireCondition(matches.length === 1, 'ambiguous_control', `Ambiguous control ${JSON.stringify(query)}; candidates: ${JSON.stringify(choices.map((binding) => this.references.describe(binding)))}`);
    this.remember(choices[0]);
    await this.assertCurrent();
    return matches[0];
  }

  /** Short host-issued identity for an object discovered in this context. */
  ref(target) {
    const binding = this.objectBinding(target);
    this.references.lookup(binding.ref);
    this.remember(binding);
    return binding.ref;
  }

  /** One read-only JSON snapshot of the track's active MIDI playlist, clips, notes and positions. */
  async midi(trackNameOrUidOrRef, options = {}) {
    const track = await this.track(trackNameOrUidOrRef);
    return readMidiSnapshot(this.client, this.pin.session, track, this.ref(track), options, () => this.assertCurrent());
  }

  /** Fresh detached JSON; track/effect targets list controls (≤ 64 per page) with refs. */
  async describe(target, options = {}) {
    requireCondition(options !== null && typeof options === 'object' && !Array.isArray(options)
      && Object.keys(options).every((key) => ['filter', 'offset', 'limit'].includes(key)), 'invalid_describe_options', 'Use optional filter, offset and limit');
    requireCondition(options.filter === undefined || (typeof options.filter === 'string' && options.filter.trim().length > 0 && options.filter.length <= 256),
      'invalid_describe_options', 'filter must contain 1..256 characters');
    requireCondition((options.offset === undefined || (Number.isSafeInteger(options.offset) && options.offset >= 0))
      && (options.limit === undefined || (Number.isSafeInteger(options.limit) && options.limit >= 1 && options.limit <= 64)),
    'invalid_describe_options', 'offset must be a nonnegative safe integer; limit must be an integer from 1 to 64');
    const offset = options.offset ?? 0; const limit = options.limit ?? 64;
    const binding = typeof target === 'string' ? this.references.lookup(target) : this.objectBinding(target);
    await this.resolveReference(binding);
    const description = this.references.describe(binding);
    if (binding.kind === 'control') return description;
    const { track, effect } = binding;
    const collections = effect ? [effect.object.controls] : [track.object.controls, track.object.main.controls];
    const snapshots = await Promise.all(collections.map(async (collection) => {
      // Store.load performs a fresh GET and hydrates the same collection; keep its raw reply.
      const native = nodeReply(await this.client.store.load(collection.path, { properties: true, children: true, levels: 2, flatvalue: true, commands: false }));
      return (native.children ?? []).map((raw) => {
        const cid = childId(raw); const properties = nodeReply(raw).properties;
        requireCondition(cid, 'invalid_engine_reply', 'Control has no semantic ID');
        return { id: cid, properties, collection };
      }).filter((row) => !effect || row.properties.initialized === true)
        .sort((a, b) => {
          const order = (p) => (typeof p.order === 'number' && Number.isFinite(p.order) ? p.order : Number.MAX_VALUE);
          return order(a.properties) - order(b.properties) || a.id.localeCompare(b.id);
        });
    }));
    const filter = options.filter === undefined ? undefined : folded(options.filter);
    const matches = snapshots.flat().filter(({ id, properties }) => filter === undefined
      || folded(id).includes(filter) || (typeof properties.name === 'string' && folded(properties.name).includes(filter)));
    const pageRows = matches.slice(offset, offset + limit);
    const controls = pageRows.map(({ id, properties, collection }) => {
      const control = collection.byId(id);
      requireCondition(control && text(properties.uid) && control.uid.value === properties.uid && control.name.value === properties.name,
        'stale_reference', 'SDK control identity or name differs from the native snapshot; refresh discovery');
      const child = this.references.bind(this.pin.session, this.pin.packageUid, track.object, effect?.object, control, effect?.name);
      this.remember(child, false);
      return { binding: child, description: this.describeControl(child, properties, description) };
    });
    await this.assertCurrent();
    for (const control of controls) this.references.lookup(control.binding.ref);
    const more = offset + controls.length < matches.length;
    return { ...description, controls: controls.map((control) => control.description), total: matches.length,
      offset, limit, more, nextOffset: more ? offset + controls.length : null };
  }

  /** Listed values are detached from a fresh engine reply, never read from SDK cells. */
  describeControl(binding, properties, parent) {
    const number = (value) => typeof value === 'number' && Number.isFinite(value);
    const scalar = (value) => typeof value === 'boolean' || number(value);
    const control = binding.control.object;
    return { ref: binding.ref, kind: 'control', id: control.id, name: text(properties.name) ?? control.id, track: parent.track,
      ...(parent.trackType === undefined ? {} : { trackType: parent.trackType }),
      ...(parent.slot === undefined ? {} : { slot: parent.slot }),
      ...(parent.pluginId === undefined ? {} : { pluginId: parent.pluginId }),
      ...(number(properties.normalized_value) ? { normalized: properties.normalized_value } : {}),
      ...(scalar(properties.real_value) ? { real: properties.real_value } : {}),
      ...(typeof properties.string_value === 'string' ? { display: properties.string_value } : {}),
      ...(typeof properties.discrete === 'boolean' ? { discrete: properties.discrete } : {}),
      ...(Array.isArray(properties.real_values) && properties.real_values.every(scalar) ? { realValues: [...properties.real_values] } : {}),
      ...(Array.isArray(properties.string_values) && properties.string_values.every((value) => typeof value === 'string') ? { displayValues: [...properties.string_values] } : {}),
      realUnits: 'engine_native_unspecified' };
  }

  /** Recheck pinned focus/package/connection plus resolved track identities. Unpinned: no-op. */
  async assertCurrent() {
    requireCondition(!this.disposed, 'context_closed', 'This request context has been disposed');
    if (this.pin) await this.assert(false);
  }

  /** assertCurrent plus writable-session check. */
  async assertWritable() { await this.assert(true); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.offStatus(); this.offSessions(); this.trackPins.clear();
    this.objects.clear(); this.referencePins.clear();
  }

  checkTrackUid(track) {
    requireCondition(track.uid.value === track.id, 'stale_track', 'Track UID does not match its SDK object');
  }

  /** Aux buses and the main output matching a query; cue buses are never targets. */
  async busesMatching(session, query) {
    await session.buses.reload();
    const q = query.replace(/^luna\//, '');
    const slugOf = (v) => folded(v).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    const buses = session.buses.items.filter((b) => b.busType.value === 'aux' || b.busType.value === 'master');
    for (const bus of buses) this.checkTrackUid(bus);
    const byUid = buses.filter((b) => b.id === q);
    if (byUid.length) return byUid;
    if (['master', 'main', 'main-output', 'main output'].includes(folded(q))) return buses.filter((b) => b.busType.value === 'master');
    const named = buses.filter((b) => typeof b.name.value === 'string' && folded(b.name.value) === folded(q));
    return named.length ? named : buses.filter((b) => typeof b.name.value === 'string' && slugOf(b.name.value) === slugOf(q));
  }

  async freshTracks(session, includeSystem = false) {
    await session.tracks.reload();
    const native = await this.get(session.tracks.path, true);
    const identities = new Map((native.children ?? []).map((child) => [childId(child), nodeReply(child).properties]));
    const tracks = session.tracksInOrder;
    for (const track of tracks) {
      const properties = identities.get(track.id);
      // The SDK can retain detached cells when remove/add arrives in one event batch.
      requireCondition(properties?.uid === track.id && properties.name === track.name.value && properties.track_type === track.trackType.value,
        'stale_track', 'SDK track identity or name differs from the native snapshot; refresh discovery after the lifecycle change');
      this.checkTrackUid(track);
    }
    return tracks.filter((t) => includeSystem || !isSystemTrack(t.trackType.value));
  }

  async assert(writable) {
    const { session, properties } = await this.current();
    if (writable) requireCondition(properties.read_only === false, 'session_read_only', 'Session is read-only or its writable state is unknown');
    if (this.trackPins.size) {
      await session.tracks.reload();
      const pinnedBuses = [...this.trackPins.values()].some((channel) => channel.busType !== undefined);
      if (pinnedBuses) await session.buses.reload();
      for (const [uid, pinned] of this.trackPins) {
        const current = (pinned.busType !== undefined ? session.buses : session.tracks).items.find((channel) => channel.id === uid);
        requireCondition(current === pinned && current.uid.value === uid, 'stale_track', 'A previously resolved track or bus was removed or replaced');
      }
      requireCondition(this.pin?.generation === this.generation, 'stale_session', 'Focus or connection changed while verifying tracks');
    }
    await this.references.validateMany(this.referencePins.values(), session, this.pin.packageUid);
  }

  query(value) {
    requireCondition(typeof value === 'string' && value.trim().length > 0, 'invalid_query', 'Query must be a nonempty name or reference');
    return value.trim();
  }

  binding(track) {
    requireCondition(this.pin, 'no_focused_session', 'Resolve a session before creating references');
    return this.references.bind(this.pin.session, this.pin.packageUid, track);
  }

  remember(binding, pin = true) {
    const object = referenceObject(binding);
    const previous = this.objects.get(object);
    requireCondition(!previous || previous.ref === binding.ref, 'stale_reference', 'A resolved SDK object changed identity; begin a fresh request');
    this.objects.set(object, binding);
    if (pin) this.referencePins.set(binding.ref, binding);
  }

  /** Forget a track pin after the script itself deleted the track (studio.removeTrack). */
  forgetTrack(uid) {
    this.trackPins.delete(uid);
    for (const [ref, binding] of this.referencePins) if (binding.track.uid === uid) this.referencePins.delete(ref);
  }

  /** Studio-only post-command verification. The SDK remains unmodified: clear once, read
   * the slot independently, then retire only the references this removal invalidated. */
  async afterCommand(path, data) {
    if (!this.pin || path !== `/sessions/${this.pin.uid}/set_inserts`
      || data?.session_uid !== this.pin.uid || typeof data.channel_uid !== 'string'
      || !Array.isArray(data.inserts)) return;
    const removed = data.inserts.filter((i) => i?.plugin_id === '' && typeof i.insert_type === 'string');
    if (!removed.length) return;
    const { session } = await this.current();
    await Promise.all([session.tracks.reload(), session.buses.reload()]);
    const channel = [...session.tracks.items, ...session.buses.items].find((c) => c.id === data.channel_uid);
    requireCondition(channel, 'unverified_removal', 'Removal was sent but its channel is no longer available');
    for (const insert of removed) {
      requireCondition(/^[A-Za-z0-9_]+$/.test(insert.insert_type), 'unverified_removal', 'Removal slot is not recognized');
      const slotPath = `${channel.path}/effects/${insert.insert_type}`;
      let empty = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const reply = nodeReply(await this.client.store.load(slotPath, { flatvalue: true, children: false, commands: false }));
        empty = reply.properties.plugin_id === null || reply.properties.plugin_id === '';
        if (empty) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      requireCondition(empty, 'unverified_removal', 'Removal was sent but the slot did not read back empty; inspect it before retrying');
      // Old refs must still reject. Only the request's automatic pins are retired so an
      // ordinary fresh lookup can return unknown_effect instead of poisoning the script.
      for (const binding of this.references.entries.values()) {
        if (binding.effect?.path === slotPath) this.references.invalid.add(binding.ref);
      }
      for (const [ref, binding] of this.referencePins) {
        if (binding.effect?.path === slotPath) this.referencePins.delete(ref);
      }
      for (const [object, binding] of this.objects) {
        if (binding.effect?.path === slotPath) this.objects.delete(object);
      }
    }
    await this.assertCurrent();
  }

  objectBinding(target, kind) {
    const binding = this.objects.get(target);
    requireCondition(binding, 'unbound_target', 'Resolve this object through context.track/effect/control first');
    requireCondition(!kind || kind === binding.kind, 'reference_kind_mismatch', `Expected a ${kind} object`);
    return binding;
  }

  async resolveReference(binding) {
    this.references.lookup(binding.ref);
    const { session } = await this.current();
    await session.tracks.reload();
    await this.references.validate(binding, session, this.pin.packageUid);
    const object = referenceObject(binding);
    if (binding.kind === 'track') {
      await Promise.all([binding.track.object.reload({ flatvalue: true, commands: false }), binding.track.object.main.controls.reload()]);
    } else await object.reload({ flatvalue: true, commands: false });
    this.trackPins.set(binding.track.object.id, binding.track.object);
    this.remember(binding);
    await this.assertCurrent();
    return object;
  }

  async get(path, children = false) {
    return nodeReply(await this.client.raw.get(path, { flatvalue: true, commands: false, children, ...(children ? { levels: 2 } : {}) }));
  }

  async current() {
    requireCondition(!this.disposed, 'context_closed', 'This request context has been disposed');
    requireCondition(this.client.connected, 'disconnected', 'LUNA connection is not live');
    const generation = this.generation;
    if (this.pin) requireCondition(this.pin.generation === generation, 'stale_session', 'Focus or connection changed during this request');
    await this.client.sessions.ready();
    const root = await this.get('/sessions', true);
    const uid = text(root.properties.focused_session);
    requireCondition(uid && (root.children ?? []).some((child) => childId(child) === uid), 'no_focused_session', 'No unambiguous focused session is open');
    await this.client.sessions.items.reload();
    const session = this.client.sessions.items.byId(uid);
    requireCondition(session, 'stale_session', 'Focused session disappeared while loading');
    await session.ready();
    keepLoopOnSeek(session.transport);
    const properties = (await this.get(session.path)).properties;
    requireCondition(properties.loaded === true, 'session_loading', 'Focused session has not finished loading');
    const packageUid = text(properties.session_package_uid);
    requireCondition(packageUid, 'invalid_engine_reply', 'Focused session has no package UID');
    requireCondition(generation === this.generation, 'stale_session', 'Focus or connection changed while reading the session');
    if (this.pin) {
      requireCondition(this.pin.uid === uid && this.pin.packageUid === packageUid && this.pin.session === session,
        'stale_session', 'Focused session or package changed during this request');
    } else this.pin = { uid, packageUid, generation, session };
    return { session, properties };
  }
}
