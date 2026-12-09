// Resolve and validate references to LUNA session objects.

import { randomBytes } from 'node:crypto';
import { requireCondition } from './errors.js';

const text = (value) => typeof value === 'string' && value.length > 0;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Reserve the entire namespace, including malformed refs: never reinterpret one as a name. */
export const isReference = (value) => /^(?:track|effect|control|operation):/.test(value);
export const referenceObject = (binding) => binding.control?.object ?? binding.effect?.object ?? binding.track.object;

export class ScriptReferenceRegistry {
  constructor(client) {
    this.client = client;
    this.epoch = randomBytes(6).toString('base64url');
    this.generation = 0;
    this.sequence = 0;
    this.entries = new Map();
    this.identities = new Map();
    this.invalid = new Set();
    this.disposed = false;
    this.observationRevision = 0;
    this.offStatus = client.raw.onStatus(() => { this.generation++; this.observationRevision++; });
    this.offSessions = client.raw.subscribe('/sessions', (event) => {
      this.observationRevision++;
      if (event.path === '/sessions/focused_session' || /^\/sessions\/[^/]+\/(?:session_package_uid|loaded)$/.test(event.path)
        || (event.operation && /^\/sessions\/[^/]+$/.test(event.path))) this.generation++;
      if (event.operation === 'removed') {
        for (const binding of this.entries.values()) {
          const paths = [binding.track.path, binding.effect?.path, binding.control?.path];
          if (paths.some((p) => p && (p === event.path || p.startsWith(`${event.path}/`)))) this.invalid.add(binding.ref);
        }
      }
    }, { recursive: true });
  }

  bind(session, packageUid, track, effect, control, pluginName) {
    requireCondition(!this.disposed, 'references_closed', 'This reference registry has closed');
    requireCondition(text(track.uid.value) && track.uid.value === track.id, 'stale_track', 'Cannot reference an unidentified track');
    const trackIdentity = Object.freeze({ object: track, path: track.path, uid: track.uid.value });
    let effectIdentity;
    if (effect) {
      requireCondition(text(effect.uid.value) && text(effect.pluginId.value) && Number.isFinite(effect.instanceId.value)
        && effect.instanceId.value !== null && effect.loaded.value === true && !effect.pluginLicenseError.value,
      'plugin_unavailable', 'Cannot reference an unloaded or unidentified plugin');
      effectIdentity = Object.freeze({ object: effect, path: effect.path, uid: effect.uid.value,
        pluginId: effect.pluginId.value, instanceId: effect.instanceId.value, name: pluginName ?? effect.pluginId.value });
    }
    let controlIdentity;
    if (control) {
      requireCondition(text(control.uid.value) && (!effect || control.initialized.value === true), 'control_unavailable', 'Cannot reference an unidentified or uninitialized parameter');
      controlIdentity = Object.freeze({ object: control, path: control.path, uid: control.uid.value });
    }
    const kind = control ? 'control' : effect ? 'effect' : 'track';
    const key = JSON.stringify([this.generation, session.uid, packageUid, kind, track.path, trackIdentity.uid,
      effectIdentity?.path, effectIdentity?.uid, effectIdentity?.pluginId, effectIdentity?.instanceId, controlIdentity?.path, controlIdentity?.uid]);
    const previous = this.identities.get(key);
    const target = control ?? effect ?? track;
    if (previous && !this.invalid.has(previous.ref) && referenceObject(previous) === target) return previous;
    requireCondition(this.entries.size < 4096, 'reference_limit', 'Reference registry is full; existing references have not been evicted or reused');
    const binding = Object.freeze({ ref: `${kind}:${this.epoch}:${(++this.sequence).toString(36)}`, kind,
      generation: this.generation, session, packageUid, track: trackIdentity,
      ...(effectIdentity ? { effect: effectIdentity } : {}), ...(controlIdentity ? { control: controlIdentity } : {}) });
    this.entries.set(binding.ref, binding); this.identities.set(key, binding);
    return binding;
  }

  lookup(ref, kind) {
    requireCondition(!this.disposed, 'references_closed', 'This reference registry has closed');
    const binding = this.entries.get(ref);
    requireCondition(binding, 'unknown_reference', `Unknown reference ${JSON.stringify(ref)}; rediscover the target in this host`);
    requireCondition(!kind || binding.kind === kind, 'reference_kind_mismatch', `Expected a ${kind} reference, received ${binding.kind}`);
    this.checkGeneration(binding);
    return binding;
  }

  /** Independent native identity reads; no name/path rebinding or writes. Snapshot checking,
   * not an atomic engine-side compare-and-set. */
  async validate(binding, session, packageUid, properties = (path, filter) => this.properties(path, filter)) {
    this.checkGeneration(binding);
    const channel = binding.track.object;
    requireCondition(session === binding.session && packageUid === binding.packageUid
      && (channel.busType !== undefined ? session.buses : session.tracks).items.some((item) => item === channel),
    'stale_reference', `Target scope changed for ${binding.ref}; resolve a new reference`);
    const requests = [properties(binding.track.path, ['uid'])];
    if (binding.effect) requests.push(properties(binding.effect.path, ['uid', 'plugin_id', 'external_sdk_instance_id', 'plugin_error', 'plugin_license_error']));
    if (binding.control) requests.push(properties(binding.control.path, ['uid', 'initialized']));
    const [track, ...rest] = await Promise.all(requests);
    requireCondition(track?.uid === binding.track.uid, 'stale_reference', `Track changed for ${binding.ref}`);
    if (binding.effect) {
      const effect = rest.shift();
      requireCondition(effect?.uid === binding.effect.uid && effect.plugin_id === binding.effect.pluginId
        && effect.external_sdk_instance_id === binding.effect.instanceId && !effect.plugin_error && !effect.plugin_license_error,
      'stale_reference', `Plugin instance changed for ${binding.ref}; resolve a new reference`);
    }
    if (binding.control) {
      const control = rest.shift();
      requireCondition(control?.uid === binding.control.uid && (!binding.effect || control.initialized === true),
        'stale_reference', `Control changed for ${binding.ref}; resolve a new reference`);
    }
    this.checkGeneration(binding);
  }

  /** One assertion pass can pin a track, its effect and several controls. Share their
   * identical native identity reads within this pass only, retaining every binding's
   * checks and validation order. Any observed session update invalidates the shared
   * reads; the next assertion (including each write) always starts with fresh reads. */
  async validateMany(bindings, session, packageUid) {
    const reads = new Map();
    const properties = (path, filter) => {
      const key = JSON.stringify([path, filter]);
      const prior = reads.get(key);
      if (prior?.revision === this.observationRevision) return prior.result;
      const entry = { revision: this.observationRevision, result: this.properties(path, filter) };
      reads.set(key, entry);
      return entry.result;
    };
    for (const binding of bindings) await this.validate(binding, session, packageUid, properties);
  }

  describe(binding) {
    const { track, effect, control } = binding;
    const target = referenceObject(binding);
    const name = control?.object.name.value ?? effect?.name ?? track.object.name.value;
    const description = { ref: binding.ref, kind: binding.kind, name: String(name ?? target.id),
      track: String(track.object.name.value ?? ''),
      ...(track.object.trackType?.value === undefined ? {} : { trackType: track.object.trackType.value }),
      ...(track.object.busType?.value === undefined ? {} : { busType: track.object.busType.value }),
      ...(effect ? { slot: effect.object.id, pluginId: effect.pluginId } : {}) };
    if (control) {
      const c = control.object;
      if (typeof c.normalized.value === 'number') description.normalized = c.normalized.value;
      if (typeof c.real.value === 'number' || typeof c.real.value === 'boolean') description.real = c.real.value;
      if (typeof c.display.value === 'string') description.display = c.display.value;
      if (typeof c.discrete.value === 'boolean') description.discrete = c.discrete.value;
      if (Array.isArray(c.realValues.value)) description.realValues = [...c.realValues.value];
      if (Array.isArray(c.displayValues.value)) description.displayValues = [...c.displayValues.value];
      description.realUnits = 'engine_native_unspecified';
    }
    return description;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.offStatus(); this.offSessions();
    this.entries.clear(); this.identities.clear(); this.invalid.clear();
  }

  checkGeneration(binding) {
    requireCondition(!this.disposed && this.client.connected && binding.generation === this.generation && !this.invalid.has(binding.ref),
      'stale_reference', `Reference ${binding.ref} expired after a target, session or connection change; rediscover it`);
  }

  async properties(path, propfilter) {
    const reply = await this.client.raw.get(path, { flatvalue: true, properties: true, children: false, commands: false, propfilter });
    requireCondition(record(reply) && record(reply.properties), 'stale_reference', 'Referenced native object is unavailable');
    return reply.properties;
  }
}
