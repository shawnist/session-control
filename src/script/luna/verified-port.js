// Verify engine writes against readback.

import { isDeepStrictEqual } from 'node:util';
import { Luna } from '../../sdk.js';
import { ActionError, errorInfo } from './errors.js';

// ---- normalized acceptance (src/normalized-acceptance.ts) -------------------------------------

const maximumTolerance = 0.001;
const isNormalized = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const validTolerance = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximumTolerance;

/** Disabled by default; a caller cannot expand the approved absolute bound. */
export function validateNormalizedTolerance(value) {
  if (value === undefined) return 0;
  if (!validTolerance(value)) throw new ActionError('invalid_verification_options', 'normalizedTolerance must be a finite number from 0 to 0.001');
  return value;
}

/** Only used after the caller's existing strict comparison did not match. */
export function normalizedAcceptance(requested, before, after, tolerance) {
  if (!validTolerance(tolerance) || tolerance === 0
    || !isNormalized(requested) || requested === 0 || requested === 1
    || !isNormalized(before.normalizedValue) || !isNormalized(after.normalizedValue)
    || after.normalizedValue === 0 || after.normalizedValue === 1
    || typeof before.controlType !== 'string' || !before.controlType.trim()
    || before.controlType !== after.controlType
    || before.initialized !== true || after.initialized !== true
    || before.discrete !== false || after.discrete !== false
    || before.numSteps !== 0 || after.numSteps !== 0) return undefined;
  const absoluteDifference = Math.abs(requested - after.normalizedValue);
  if (absoluteDifference > tolerance) return undefined;
  return Object.freeze({ policy: 'normalized_control_tolerance', absoluteTolerance: tolerance, absoluteDifference, quantization: 'unproven' });
}

// ---- the port ---------------------------------------------------------------------------------

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const scalar = (value) => typeof value === 'boolean' || finite(value);
const controlPath = /^\/sessions\/[^/]+\/(?:tracks|buses)\/[^/]+\/(?:(?:outputs|effects)\/[^/]+\/)?controls\/[^/]+$/;
const controlProperties = ['control_type', 'discrete', 'initialized', 'num_steps', 'value', 'normalized_value', 'real_value', 'string_value', 'touch_count'];
// Track/bus output path plus fresh control_type/discrete metadata below excludes plugin parameters,
// pan controls, gain trim and arbitrary properties named `normalized_value`.
const mixerGainPath = /^\/sessions\/[^/]+\/(?:tracks|buses)\/[^/]+\/outputs\/[^/]+\/controls\/gain$/;

function controlValues(properties) {
  return Object.freeze({
    ...(typeof properties.control_type === 'string' ? { controlType: properties.control_type.slice(0, 128) } : {}),
    ...(typeof properties.discrete === 'boolean' ? { discrete: properties.discrete } : {}),
    ...(typeof properties.initialized === 'boolean' || properties.initialized === null ? { initialized: properties.initialized } : {}),
    ...(finite(properties.num_steps) ? { numSteps: properties.num_steps } : {}),
    ...(scalar(properties.value) ? { nativeValue: properties.value } : {}),
    ...(finite(properties.normalized_value) ? { normalizedValue: properties.normalized_value } : {}),
    ...(scalar(properties.real_value) ? { realValue: properties.real_value } : {}),
    ...(typeof properties.string_value === 'string' ? { display: properties.string_value.slice(0, 256) } : {}),
    ...(finite(properties.touch_count) ? { touchCount: properties.touch_count } : {}),
  });
}

/** Diagnostics must not evaluate payload accessors or fail an otherwise valid command. */
function ownDataValue(value, key) {
  try { return record(value) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined; } catch { return undefined; }
}
function touchRequest(path, data) {
  try {
    const { node, name } = Luna.splitPath(path);
    if (name !== 'set_touch' || !controlPath.test(node)) return undefined;
    const requested = ownDataValue(data, 'touch');
    return typeof requested === 'boolean' ? Object.freeze({ requested }) : undefined;
  } catch { return undefined; }
}

/** Keep receipts detached and bounded without changing the comparison or transmitted value. */
function valueSummary(value) {
  if (typeof value === 'number' && !Number.isFinite(value)) return Object.freeze({ type: 'number', value: String(value) });
  if (value === undefined) return Object.freeze({ type: 'undefined' });
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return Object.freeze({ type: typeof value });
    if (Buffer.byteLength(json) > 1024) return Object.freeze({ type: typeof value, bytes: Buffer.byteLength(json), truncated: true });
    const copy = JSON.parse(json);
    const freeze = (item) => {
      if (item && typeof item === 'object') { for (const child of Object.values(item)) freeze(child); Object.freeze(item); }
      return item;
    };
    return freeze(copy);
  } catch { return Object.freeze({ type: typeof value, unserializable: true }); }
}

/** Decorates the public SDK Port; no domain-method replacements or mutation retries.
 * This is neither atomic fencing nor a session/recording policy. Verification failure may
 * leave a real write: SDK cache rollback does not undo the engine. */
export class VerifiedPort {
  constructor(port, options = {}) {
    this.port = port;
    this.completed = [];
    this.sequence = 0;
    this.tail = Promise.resolve();
    const resolved = {
      attempts: 3, intervalMs: 10, readTimeoutMs: 1000, absoluteTolerance: 1e-6, relativeTolerance: 1e-6, unverifiable: 'acknowledge', receiptLimit: 1024,
      beforeWrite: async () => {},
      afterPost: async () => {},
      readback: (path, readOptions) => this.port.get(path, readOptions),
      closeUnderlying: true,
      ...options,
      normalizedTolerance: validateNormalizedTolerance(options.normalizedTolerance),
    };
    const bounded = (n, max) => Number.isFinite(n) && n >= 0 && n <= max;
    if (!Number.isInteger(resolved.attempts) || resolved.attempts < 1 || resolved.attempts > 10
      || !bounded(resolved.intervalMs, 1000) || !bounded(resolved.readTimeoutMs, 10000) || resolved.readTimeoutMs === 0
      || !bounded(resolved.absoluteTolerance, 1) || !bounded(resolved.relativeTolerance, 1)
      || !['acknowledge', 'reject'].includes(resolved.unverifiable)
      || !Number.isInteger(resolved.receiptLimit) || resolved.receiptLimit < 1 || resolved.receiptLimit > 4096
      || typeof resolved.beforeWrite !== 'function' || typeof resolved.afterPost !== 'function' || typeof resolved.readback !== 'function') {
      throw new ActionError('invalid_verification_options', 'Invalid verified-port bounds or policy');
    }
    this.options = Object.freeze(resolved);
  }

  get connected() { return this.port.connected; }
  get receipts() { return this.completed.slice(); }
  checkpoint() { return this.sequence; }
  receiptsSince(from) {
    if (!Number.isInteger(from) || from < 0 || from > this.sequence) throw new ActionError('invalid_checkpoint', 'Checkpoint does not belong to this receipt range');
    return { from, to: this.sequence, dropped: Math.max(0, (this.completed[0]?.sequence ?? this.sequence + 1) - from - 1),
      receipts: this.completed.filter((receipt) => receipt.sequence > from) };
  }
  get(path, options) { return this.port.get(path, options); }
  subscribe(path, handler, options) { return this.port.subscribe(path, handler, options); }
  onStatus(listener) { return this.port.onStatus(listener); }
  close() { return this.options.closeUnderlying ? this.port.close() : Promise.resolve(); }

  async post(path, data) {
    const start = performance.now();
    const startedAtUnixMs = Date.now();
    let dispatchedAtUnixMs;
    let dispatched = false;
    let touch = touchRequest(path, data);
    try {
      await this.options.beforeWrite(path, 'post');
      dispatched = true;
      dispatchedAtUnixMs = Date.now();
      const result = await this.port.post(path, data);
      try { await this.options.afterPost(path, data); } catch (error) {
        const info = errorInfo(error);
        throw new ActionError(info.code, info.message, 'unknown');
      }
      const touchCount = touch ? ownDataValue(result, 'touch_count') : undefined;
      if (touch && finite(touchCount)) touch = Object.freeze({ ...touch, observedTouchCount: touchCount });
      this.append({ kind: 'command', path, outcome: 'acknowledged', verification: 'acknowledgement_only', reads: 0, elapsedMs: performance.now() - start,
        ...(touch ? { touch } : {}), timing: { startedAtUnixMs, dispatchedAtUnixMs } });
      return result;
    } catch (error) {
      this.append({ kind: 'command', path, outcome: dispatched ? 'unknown' : 'not_dispatched', verification: 'none', error: errorInfo(error), reads: 0, elapsedMs: performance.now() - start,
        ...(touch ? { touch } : {}), timing: { startedAtUnixMs, ...(dispatchedAtUnixMs === undefined ? {} : { dispatchedAtUnixMs }) } });
      throw error;
    }
  }

  set(path, payload) {
    const result = this.tail.then(() => this.setOnce(path, payload));
    this.tail = result.catch(() => {});
    return result;
  }

  append(receipt) {
    this.completed.push(Object.freeze({ ...receipt, timing: Object.freeze({ ...receipt.timing, finishedAtUnixMs: Date.now() }),
      ...(receipt.error ? { error: Object.freeze({ ...receipt.error }) } : {}), sequence: ++this.sequence }));
    if (this.completed.length > this.options.receiptLimit) this.completed.shift();
  }

  async read(node, property, hydrate = false) {
    const inspectGain = property === 'normalized_value' && mixerGainPath.test(node);
    const inspectControl = controlPath.test(node);
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new ActionError('verification_read_timeout', 'Independent property read timed out')), this.options.readTimeoutMs); });
    const options = { properties: true, children: false, commands: false,
      propfilter: [...new Set(['uid', property, ...(inspectControl ? controlProperties : [])])], flatvalue: true };
    let reply;
    try {
      reply = await Promise.race([hydrate ? this.options.readback(node, options) : this.port.get(node, options), timeout]);
    } finally { clearTimeout(timer); }
    const props = record(reply) && record(reply.properties) ? reply.properties : {};
    const uid = props.uid;
    const mixerGain = inspectGain && props.control_type === 'gain' && props.discrete === false ? {
      ...(typeof props.real_value === 'number' && Number.isFinite(props.real_value) ? { realValue: props.real_value } : {}),
      ...(typeof props.string_value === 'string' ? { display: props.string_value.slice(0, 256) } : {}),
    } : undefined;
    return { ...(typeof uid === 'string' && uid ? { uid } : {}), readable: Object.hasOwn(props, property), value: props[property],
      ...(inspectControl ? { control: controlValues(props), ...(typeof props.control_type === 'string' ? { controlType: props.control_type } : {}) } : {}),
      ...(mixerGain ? { mixerGain } : {}) };
  }

  matches(expected, actual) {
    if (Object.is(expected, actual)) return true;
    if (typeof expected === 'number' && typeof actual === 'number') return Number.isFinite(expected) && Number.isFinite(actual)
      && Math.abs(expected - actual) <= Math.max(this.options.absoluteTolerance, this.options.relativeTolerance * Math.max(Math.abs(expected), Math.abs(actual)));
    return isDeepStrictEqual(expected, actual);
  }

  async setOnce(path, payload) {
    const start = performance.now();
    const startedAtUnixMs = Date.now();
    let dispatchedAtUnixMs;
    const requested = payload instanceof Luna.FloatLiteral ? payload.value : payload;
    const inputRepresentation = payload instanceof Luna.FloatLiteral ? 'float_literal' : typeof payload === 'number' ? 'number' : undefined;
    let dispatched = false, reads = 0, observed, uid;
    let before, after, normalizedFaderMismatch;
    const observations = [];
    const observe = async (node, property, phase) => {
      reads++;
      const stamp = () => ({ phase, elapsedMs: performance.now() - start, atUnixMs: Date.now() });
      try {
        const snapshot = await this.read(node, property, phase === 'readback');
        observations.push(Object.freeze({ ...stamp(), ...(snapshot.uid === undefined ? {} : { nodeUid: snapshot.uid }),
          readable: snapshot.readable, value: valueSummary(snapshot.value), ...(snapshot.control ? { control: snapshot.control } : {}) }));
        return snapshot;
      } catch (error) {
        const info = errorInfo(error);
        observations.push(Object.freeze({ ...stamp(), error: Object.freeze({ code: info.code.slice(0, 128), message: info.message.slice(0, 512) }) }));
        throw error;
      }
    };
    const common = () => ({ kind: 'property', path, reads, elapsedMs: performance.now() - start,
      requested: valueSummary(requested), ...(uid === undefined ? {} : { nodeUid: uid }),
      observations: Object.freeze([...observations]), ...(inputRepresentation === undefined ? {} : { inputRepresentation }),
      timing: { startedAtUnixMs, ...(dispatchedAtUnixMs === undefined ? {} : { dispatchedAtUnixMs }) } });
    const fail = (code, message) => { throw new ActionError(code, message, dispatched ? 'unknown' : 'none'); };
    try {
      const canonical = path.startsWith('/') && !path.includes('?') && !path.endsWith('/');
      const { node, name: property } = Luna.splitPath(path);
      if (canonical && property === 'normalized_value'
        && (typeof requested !== 'number' || !Number.isFinite(requested) || requested < 0 || requested > 1)) {
        fail('invalid_normalized_value', 'normalized_value must be a finite number from 0 to 1');
      }
      await this.options.beforeWrite(path, 'set');
      let reason;
      if (!canonical) reason = 'unsupported_property_path';
      else {
        before = await observe(node, property, 'before');
        uid = before.uid;
        if (!before.readable) reason = 'property_unreadable';
        else if (!uid) reason = 'missing_uid';
        else if (property === 'uid') reason = 'identity_property_change';
      }
      if (reason && this.options.unverifiable === 'reject') fail('unverifiable_property', `Cannot verify this property write: ${reason}`);
      dispatched = true;
      dispatchedAtUnixMs = Date.now();
      await this.port.set(path, payload);
      if (reason) {
        this.append({ ...common(), outcome: 'acknowledged', verification: 'acknowledgement_only', reason });
        return;
      }
      for (let attempt = 0; attempt < this.options.attempts; attempt++) {
        after = await observe(node, property, 'readback');
        observed = after.value;
        if (after.uid !== uid) fail('node_replaced', 'Node UID changed during the property write');
        if (!after.readable) fail('property_unreadable', 'Property disappeared during readback');
        if (this.matches(requested, observed)) {
          this.append({ ...common(), observed: valueSummary(observed), outcome: 'verified_property', verification: 'property_and_uid' });
          return;
        }
        const acceptance = canonical && property === 'normalized_value' && controlPath.test(node) && before?.control && after.control
          ? normalizedAcceptance(requested, { ...before.control, controlType: before.controlType ?? '' },
            { ...after.control, controlType: after.controlType ?? '' }, this.options.normalizedTolerance) : undefined;
        if (acceptance) {
          this.append({ ...common(), observed: valueSummary(observed), outcome: 'applied_within_tolerance',
            verification: 'property_and_uid_within_tolerance', acceptance });
          return;
        }
        if (attempt + 1 < this.options.attempts) await new Promise((resolve) => setTimeout(resolve, this.options.intervalMs));
      }
      if (before?.mixerGain && after?.mixerGain && isNormalized(before.value) && isNormalized(requested) && isNormalized(observed)) {
        normalizedFaderMismatch = Object.freeze({ quantization: 'unproven', before: before.value,
          changedFromBefore: !Object.is(before.value, observed), absoluteDifference: Math.abs(requested - observed), ...after.mixerGain });
        fail('value_mismatch', `Mixer gain requested ${requested}; independent readback was ${observed}`
          + (after.mixerGain.display === undefined ? '' : ` (display ${JSON.stringify(after.mixerGain.display)})`)
          + '. Native quantization is possible but unproven. SET was dispatched once and may already have changed the session; inspect partial state before a new request.');
      }
      fail('value_mismatch', 'Engine property did not match the requested value within the readback window');
    } catch (error) {
      this.append({ ...common(), observed: valueSummary(observed), outcome: dispatched ? 'unknown' : 'not_dispatched', verification: 'none', error: errorInfo(error),
        ...(normalizedFaderMismatch ? { normalizedFaderMismatch } : {}) });
      throw error;
    }
  }
}
