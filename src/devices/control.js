// A smarter control, wrapping the SDK's Control. The SDK reads the control (name, display,
// normalized position, steps, published options); this layer adds what an agent needs on gear
// whose display is the only trustworthy value:
//
//   setTo(display)   resolve "35 %" / "-3 dB" / "DUAL", write, then verify readback
//   nudge(delta)     "+2 dB", "-5 %", or a number of steps for a stepped control
//   toggle()         flip a two-state control
//   options()        published list, else the plug-in table, else null (unknown)
//
// Every write goes through the device's gate and write path; every change reports before/after.

import { Luna } from '../sdk.js';
import { DeviceError } from './errors.js';
import { parseDisplay, matchOption, homeIn, toleranceAgainst } from './display.js';
import { mapDisplayValues } from './display-mapping.js';
import { tableOptions } from './plugins.js';

const SWITCH_TEXT = /^(on|off|in|out|true|false|bypass(ed)?|enabled?|disabled?|active|inactive)$/i;

export class SmartControl {
  constructor(device, session, { enginePath, path, controlId, pluginId = null }) {
    this.device = device;
    this.session = session;
    this.enginePath = enginePath;
    this.path = path;
    this.controlId = controlId;
    this.pluginId = pluginId;
    this.sdk = new Luna.Control(session.client, enginePath);
  }

  get writable() {
    return !this.driven && this.device.gate.check(this.enginePath).allowed;
  }

  /** A device-driven parameter (the device computes it; writes never take), or null. See UanetDevice.drivenRule. */
  get driven() {
    return this.device.drivenRule?.(this.enginePath, this.path) ?? null;
  }

  /** Current state from the mirror. Call refresh() first for a fresh read. */
  state() {
    const c = this.sdk;
    const options = this.options();
    const out = {
      path: this.path,
      name: c.name.value ?? this.controlId,
      display: c.display.value ?? null,
      normalized: c.normalized.value ?? null,
      writable: this.writable,
    };
    if (options) out.options = options;
    else if (c.discrete.value) out.steps = c.numSteps.value ?? null;
    if (this.isSwitch) out.on = this.on;
    out.methods = this.methods();
    const driven = this.driven;
    if (driven) Object.assign(out, { drivenBy: driven.drivenBy, driven: driven.note });
    return out;
  }

  async refresh() {
    await this.sdk.reload({ flatvalue: true, children: false, commands: false });
    return this.state();
  }

  options() {
    const published = this.sdk.displayValues.value;
    if (Array.isArray(published) && published.length > 0) return published.map(String);
    return tableOptions(this.pluginId, this.controlId);
  }

  get isSwitch() {
    const opts = this.options();
    if (opts) return opts.length === 2;
    if (this.sdk.discrete.value && this.sdk.numSteps.value === 2) return true;
    return SWITCH_TEXT.test(String(this.sdk.display.value ?? ''));
  }

  get on() {
    return (this.sdk.normalized.value ?? 0) >= 0.5;
  }

  methods() {
    if (!this.writable) return [];
    const m = ['setTo', 'nudge'];
    if (this.isSwitch) m.push('toggle');
    if (this.device.features.resetToDefault) m.push('resetToDefault');
    return m;
  }

  snapshot() {
    return { display: this.sdk.display.value ?? null, normalized: this.sdk.normalized.value ?? null };
  }

  _atStage(stage, fn) {
    return this.session.port.withRequestStage ? this.session.port.withRequestStage(stage, fn) : fn();
  }

  /** Write one value in the control's own units (a LUNA fader's dB) through the gate, then read back. */
  async writeReal(real) {
    await this._atStage('write', () => this.device.writeReal(this.session, this.enginePath, real, this.path));
    await this._atStage('read-back', () => this.refresh());
    return this.snapshot();
  }

  /** Write one normalized position through the gate, then read the control back. */
  async writeNormalized(n) {
    if (typeof n !== 'number' || !(n >= 0 && n <= 1)) throw new DeviceError('invalid', `normalized value must be 0..1, got ${n}`);
    await this._atStage('write', () => this.device.writeNormalized(this.session, this.enginePath, n, this.path));
    await this._atStage('read-back', () => this.refresh());
    return this.snapshot();
  }

  async _change(method, fn, wanted) {
    const driven = this.driven;
    if (driven) throw await this.device.drivenRefusal(this.session, this, driven, wanted);
    this.device.gate.assert(this.enginePath, this.path);
    await this._atStage('before-read', () => this.refresh());
    const before = this.snapshot();
    const { moveExpected, displayTarget, displayTolerance, ...extra } = (await fn()) || {};
    await this._atStage('read-back', () => this.refresh());
    const after = this.snapshot();
    if (displayTarget) {
      const shown = parseDisplay(after.display);
      extra.reached = !!shown && (shown.value === displayTarget.value
        || Math.abs(shown.value - displayTarget.value) <= (displayTolerance ?? toleranceAgainst(displayTarget, shown.decimals)));
    }
    // Any device: a write that should have moved the control, after which the device reports
    // exactly what it showed before, was overridden or ignored by the device. Say so plainly.
    if (moveExpected && after.normalized === before.normalized && after.display === before.display) {
      Object.assign(extra, {
        reached: false,
        overridden: true,
        note: `${this.path} did not move: the device overrode or ignored the write and still shows ${JSON.stringify(after.display)}. ` +
          'It may be driven by another control or by the device itself; nothing else was changed.',
      });
    }
    return { path: this.path, method, before, after, ...extra };
  }

  /** Would writing position n land on a different value (a different step, on a stepped control)? */
  _wouldMove(n) {
    const cur = this.sdk.normalized.value;
    if (typeof cur !== 'number') return false;
    const opts = this.options();
    const steps = opts ? opts.length : (this.sdk.discrete.value ? this.sdk.numSteps.value : null);
    if (Number.isInteger(steps) && steps > 1) return Math.round(n * (steps - 1)) !== Math.round(cur * (steps - 1));
    return Math.abs(n - cur) > 1e-6;
  }

  /**
   * Set by display value. `target` is a display string ("35 %", "DUAL"), a bare number in the
   * display's units, or { normalized } for a raw position.
   */
  setTo(target, { tolerance } = {}) {
    return this._change('setTo', async () => {
      if (target && typeof target === 'object' && 'normalized' in target) {
        const n = Number(target.normalized);
        const moveExpected = this._wouldMove(n);
        await this.writeNormalized(n);
        return { reached: true, moveExpected };
      }
      const opts = this.options();
      if (opts && typeof target === 'string') {
        const i = matchOption(opts, target);
        if (i >= 0) return this._toStep(i, opts.length, opts[i]);
      }
      // Matching the current display needs no mapping or write. Other text values
      // require a published/verified option list; do not guess a step ordering.
      if (!opts && typeof target === 'string' && !parseDisplay(target)
        && String(this.sdk.display.value).trim().toLowerCase() === target.trim().toLowerCase()) {
        return { reached: true, moveExpected: false };
      }
      if (!opts && typeof target === 'string' && !parseDisplay(target)) {
        const discovered = await this._formattedOptions();
        const i = matchOption(discovered, target);
        if (i >= 0) return this._toStep(i, discovered.length, discovered[i]);
      }
      // A continuous knob may end in a label ("Off", "Auto", "Limit"): that end is settable by name.
      if (!opts && typeof target === 'string' && !parseDisplay(target) && !this.sdk.discrete.value) {
        const end = await this._endLabel(target);
        if (end) {
          const moveExpected = this._wouldMove(end.normalized);
          await this.writeNormalized(end.normalized);
          const shown = String(this.sdk.display.value ?? '').trim().toLowerCase();
          return { reached: shown === target.trim().toLowerCase(), moveExpected, mapping: 'engine_formatter' };
        }
      }
      const want = parseDisplay(target);
      const cur = parseDisplay(this.sdk.display.value);
      if (!want) {
        const hint = opts ? `one of: ${opts.join(', ')}`
          : this.sdk.discrete.value || !cur ? 'a published option label or { normalized }; this control has no verified option-to-position mapping'
            : 'a number with the display units, or { normalized }';
        throw new DeviceError('invalid', `cannot set ${this.path} to ${JSON.stringify(target)}; expected ${hint}`);
      }
      // A knob resting on a label end stop shows no number now; the engine formatter can still map
      // a numeric target. Without a formatter there is nothing to map from, as before.
      if (!cur && !(await this._formatterAnswers())) {
        throw new DeviceError('invalid', `${this.path} shows ${JSON.stringify(this.sdk.display.value)}, which is not numeric and has no known option list; use { normalized }`);
      }
      if (want.unit && cur?.unit && want.unit.toLowerCase() !== cur.unit.toLowerCase()) {
        throw new DeviceError('invalid', `${this.path} is in ${cur.unit}, not ${want.unit}`);
      }
      await this._refuseForeignUnit(want, target);
      return this._home(want, tolerance, target);
    }, target);
  }

  /**
   * A unit on a control that shows none ("30%" on a 0-10 knob) is refused, not read as a bare
   * number: homing on 30 would drive the knob to its end stop. dB stays allowed, since LUNA's
   * gain displays read in dB without a unit ("-3.0"). Frequency controls with a
   * scaled display/range ("1.00 k") also accept Hz.
   */
  async _refuseForeignUnit(want, target) {
    const cur = parseDisplay(this.sdk.display.value);
    if (!want.unit || !cur || cur.unit || /^db$/i.test(want.unit)) return;
    // A frequency control may abbreviate its display to 1.00 k. Require an
    // explicit frequency identity; a scale prefix alone does not establish Hz.
    const identity = `${this.controlId} ${this.sdk.name.value ?? ''}`;
    const frequency = /(?:^|[^a-z])freq(?:uency)?(?:$|[^a-z])/i.test(identity);
    const scaled = (value) => /[\d.]\s*[kKM]\s*$/.test(String(value));
    if (/^hz$/i.test(want.unit) && frequency && scaled(this.sdk.display.value)) return;
    const range = await this.range();
    if (/^hz$/i.test(want.unit) && frequency && range
      && [range.min, range.max].some((value) => scaled(value) || /^hz$/i.test(parseDisplay(value)?.unit ?? ''))) return;
    throw new DeviceError('invalid', `${this.path} shows ${JSON.stringify(String(this.sdk.display.value).trim())} with no unit` +
      `${range ? `, from ${range.min} to ${range.max}` : ''}; give a plain number as it shows, not ${JSON.stringify(target)}. Nothing was written`);
  }

  /** Ask the read-only formatter with the transport's required numeric token type. */
  async _formatNormalized(n) {
    const answer = await this.session.port.post(`${this.enginePath}/get_string_for_normalized_value`, n);
    // LUNA lists the command on mixer controls but answers it with { error: 'uasrv.invalid_object' }
    // as the reply's data, not as an error reply. Treat that as the error it is.
    if (answer && typeof answer === 'object' && typeof answer.error === 'string') throw new Error(answer.error);
    return answer;
  }

  /** Whether the engine's read-only formatter answers for this control (absent on older hardware). */
  async _formatterAnswers() {
    const port = this.session?.port;
    if (!port?.post || !this.enginePath) return false;
    try { return typeof await this._formatNormalized(this.sdk.normalized.value ?? 0) === 'string'; } catch { return false; }
  }

  /** The position of an end-stop label on a continuous knob ({ normalized: 0 | 1 }), or null. Read-only. */
  async _endLabel(label) {
    const port = this.session?.port;
    if (!port?.post || !this.enginePath) return null;
    try {
      const [end] = await mapDisplayValues((n) => this._formatNormalized(n), [label], `${this.controlId} ${this.sdk.name.value ?? ''}`);
      return end;
    } catch { return null; }
  }

  /** Ask the read-only formatter only at declared discrete step positions. */
  async _formattedOptions() {
    const count = this.sdk.numSteps.value;
    const port = this.session?.port;
    if (!this.sdk.discrete.value || !Number.isInteger(count) || count < 2 || count > 64 || !port?.post) return null;
    try {
      const labels = await Promise.all(Array.from({ length: count }, (_, i) =>
        this._formatNormalized(i / (count - 1))));
      return labels.every((label) => typeof label === 'string' && label.trim()) ? labels : null;
    } catch { return null; }
  }

  /** The display at both ends of travel ({ min, max }), asked of the engine; null where it can't say. */
  async range() {
    const port = this.session?.port;
    if (!port?.post || !this.enginePath) return null;
    try {
      const at = (n) => this._formatNormalized(n);
      const [lo, hi] = await Promise.all([at(0), at(1)]);
      if (typeof lo !== 'string' || typeof hi !== 'string' || (lo.trim() === hi.trim())) return null;
      const a = parseDisplay(lo); const b = parseDisplay(hi);
      const reversed = a && b && a.unit.toLowerCase() === b.unit.toLowerCase() && a.value > b.value;
      return { min: (reversed ? hi : lo).trim(), max: (reversed ? lo : hi).trim() };
    } catch {
      return null;
    }
  }

  async _home(want, tolerance, requestedTarget) {
    const before = this.snapshot();
    const uid = this.sdk.uid?.value;
    const matches = (display) => {
      const shown = parseDisplay(display);
      return shown && (shown.value === want.value
        || Math.abs(shown.value - want.value) <= (tolerance ?? toleranceAgainst(want, shown.decimals)));
    };
    if (matches(before.display)) return { reached: true, writes: 0, moveExpected: false, displayTarget: want, displayTolerance: tolerance };
    if (this.device.realValue?.(this.enginePath)) return this._homeReal(want, tolerance);
    const format = (n) => this._formatNormalized(n);
    let sample;
    try {
      sample = this.session?.port?.post ? await format(before.normalized) : null;
    } catch (error) {
      // Only an explicitly absent command permits the legacy feedback fallback.
      // Timeouts, disconnections and permission refusals are not absence.
      if (!/uasrv\.invalid_object|unknown command|unsupported|not implemented/i.test(error?.message ?? '')) throw error;
      sample = null;
    }
    if (sample != null) {
      const [mapped] = await mapDisplayValues(format, [want], `${this.controlId} ${this.sdk.name.value ?? ''}`, {
        steps: this.sdk.discrete.value ? this.sdk.numSteps.value : undefined, tolerance,
      });
      if (!matches(await format(mapped.normalized))) throw new DeviceError('invalid', 'Control display mapping changed; nothing was written');
      await this.refresh();
      if (this.sdk.uid?.value !== uid || this.sdk.normalized.value !== before.normalized || this.sdk.display.value !== before.display) {
        throw new DeviceError('invalid', 'Control changed during display conversion; nothing was written');
      }
      await this.writeNormalized(mapped.normalized);
      return { reached: matches(this.sdk.display.value), writes: 1, moveExpected: true,
        displayTarget: want, displayTolerance: tolerance, mapping: 'engine_formatter' };
    }
    // When a formatter is unavailable, verify each search step by reading the display.
    let writes = 0;
    const read = async () => {
      await this._atStage(writes ? 'read-back' : 'before-read', () => this.refresh());
      return { normalized: this.sdk.normalized.value, value: parseDisplay(this.sdk.display.value)?.value ?? null, display: this.sdk.display.value };
    };
    const write = (n) => {
      writes++;
      return this._atStage('write', () => this.device.writeNormalized(this.session, this.enginePath, n, this.path));
    };
    const r = await homeIn({ read, write, target: want.value,
      tolerance: (p) => tolerance ?? toleranceAgainst(want, parseDisplay(p.display)?.decimals) });
    return { reached: r.reached, writes, moveExpected: writes > 0,
      displayTarget: want, displayTolerance: tolerance, mapping: 'feedback_search' };
  }

  /**
   * A control whose real_value is the number it shows (a LUNA fader in dB): write the target
   * itself, once, and check the fader shows it. Past the fader's travel LUNA keeps the written
   * real_value (30) but pins the fader and its display at the end (+12.0, read live), so the
   * display is the check, not real_value. On a miss the old position is written back exactly
   * and the set fails, so nothing changes.
   */
  async _homeReal(want, tolerance) {
    const { unit } = this.device.realValue(this.enginePath);
    if (want.unit && want.unit.toLowerCase() !== unit.toLowerCase()) {
      throw new DeviceError('invalid', `${this.path} is in ${unit}, not ${want.unit}; nothing was written`);
    }
    const done = { writes: 1, moveExpected: true, displayTarget: want, displayTolerance: tolerance, mapping: 'engine_real_value' };
    if (want.value === -Infinity) { // the bottom of the fader: LUNA shows "-∞" at normalized 0
      await this.writeNormalized(0);
      return { ...done, reached: parseDisplay(this.sdk.display.value)?.value === -Infinity };
    }
    if (!Number.isFinite(want.value)) throw new DeviceError('invalid', `cannot set ${this.path} to ${want.value}; nothing was written`);
    const before = this.snapshot();
    await this.writeReal(want.value);
    const landed = this.sdk.display.value;
    const shown = parseDisplay(landed);
    if (shown && (shown.value === want.value
      || Math.abs(shown.value - want.value) <= (tolerance ?? toleranceAgainst(want, shown.decimals)))) return { ...done, reached: true };
    let restored = false;
    if (typeof before.normalized === 'number') {
      await this.writeNormalized(before.normalized);
      restored = this.sdk.normalized.value === before.normalized && this.sdk.display.value === before.display;
    }
    throw new DeviceError('invalid', `${this.path} cannot be set to ${want.value} ${unit}: LUNA showed ${JSON.stringify(String(landed))}, ` +
      (restored ? `so it was put back to ${JSON.stringify(String(before.display))}; nothing changed` : `and the old level ${JSON.stringify(String(before.display))} could not be confirmed restored`),
    { reason: 'out_of_range', requested: want.value, landed, restored, effect: restored ? 'none' : 'uncertain' });
  }

  async _toStep(i, count, label) {
    const n = count > 1 ? i / (count - 1) : 0;
    const moveExpected = this._wouldMove(n);
    await this.writeNormalized(n);
    const shown = String(this.sdk.display.value ?? '');
    return { reached: matchOption([shown], label) === 0 || shown === label, moveExpected };
  }

  /** Move by a display delta ("+2 dB", -5) or, for a control with options, by whole steps. */
  nudge(delta) {
    return this._change('nudge', async () => {
      const opts = this.options();
      const d = parseDisplay(typeof delta === 'number' ? delta : String(delta ?? '').replace(/^\+/, ''));
      if (!d || !Number.isFinite(d.value)) throw new DeviceError('invalid', `cannot nudge by ${JSON.stringify(delta)}`);
      if (!opts) await this._refuseForeignUnit(d, delta);
      if (opts) {
        const now = Math.round((this.sdk.normalized.value ?? 0) * (opts.length - 1));
        const i = Math.min(opts.length - 1, Math.max(0, now + Math.round(d.value)));
        return this._toStep(i, opts.length, opts[i]);
      }
      const cur = parseDisplay(this.sdk.display.value);
      if (!cur || !Number.isFinite(cur.value)) throw new DeviceError('invalid', `${this.path} shows ${JSON.stringify(this.sdk.display.value)}; nudge needs a numeric display`);
      if (d.unit && cur.unit && d.unit.toLowerCase() !== cur.unit.toLowerCase()) {
        throw new DeviceError('invalid', `${this.path} is in ${cur.unit}, not ${d.unit}`);
      }
      const target = { value: cur.value + d.value, unit: cur.unit, decimals: Math.max(cur.decimals, d.decimals) };
      return this._home(target);
    });
  }

  toggle() {
    return this._change('toggle', async () => {
      if (!this.isSwitch) throw new DeviceError('invalid', `${this.path} is not a two-state control`);
      await this.writeNormalized(this.on ? 0 : 1);
      return { reached: true, moveExpected: true };
    });
  }

  resetToDefault() {
    return this._change('resetToDefault', async () => {
      if (!this.device.features.resetToDefault) throw new DeviceError('invalid', `${this.device.id} does not support resetToDefault`);
      await this.sdk.resetToDefault();
      return { reached: true };
    });
  }
}

/**
 * A boolean node property presented as a two-state control (LUNA's record arm is the
 * `record_enabled` property of a track, not a control). Same surface as SmartControl for
 * browse, call and undo: positions are 0 (Off) and 1 (On).
 */
export class PropertySwitch {
  constructor(device, session, { nodePath, prop, path, id, name }) {
    this.device = device;
    this.session = session;
    this.nodePath = nodePath;
    this.prop = prop;
    this.enginePath = `${nodePath}/${prop}`;
    this.path = path;
    this.controlId = id;
    const self = this;
    this.sdk = { name: { value: name }, display: { get value() { return self.snapshot().display; } } };
  }

  get _cell() { return this.session.client.store.cell(this.nodePath, this.prop); }
  get on() { return this._cell.value === true; }
  get writable() { return this.device.gate.check(this.enginePath).allowed; }
  get isSwitch() { return true; }
  options() { return ['Off', 'On']; }
  methods() { return this.writable ? ['setTo', 'toggle'] : []; }

  snapshot() {
    const v = this._cell.value;
    return { display: v === undefined || v === null ? null : v ? 'On' : 'Off', normalized: v === undefined || v === null ? null : v ? 1 : 0 };
  }

  state() {
    return { path: this.path, name: this.sdk.name.value, ...this.snapshot(), writable: this.writable, options: this.options(), on: this.on, methods: this.methods() };
  }

  async refresh() {
    await this.session.client.store.load(this.nodePath, { flatvalue: true, children: false, commands: false, propfilter: this.prop });
    return this.state();
  }

  async writeNormalized(n) {
    if (typeof n !== 'number' || !(n >= 0 && n <= 1)) throw new DeviceError('invalid', `normalized value must be 0..1, got ${n}`);
    this.device.gate.assert(this.enginePath, this.path);
    await this.session.client.store.set(this.nodePath, this.prop, n >= 0.5);
    await this.refresh();
    return this.snapshot();
  }

  async _change(method, fn) {
    this.device.gate.assert(this.enginePath, this.path);
    await this.refresh();
    const before = this.snapshot();
    await fn();
    await this.refresh();
    const after = this.snapshot();
    return { path: this.path, method, before, after, reached: true };
  }

  setTo(target) {
    return this._change('setTo', async () => {
      let on;
      if (target && typeof target === 'object' && 'normalized' in target) on = Number(target.normalized) >= 0.5;
      else if (typeof target === 'boolean') on = target;
      else if (/^(on|true|yes|armed|1)$/i.test(String(target).trim())) on = true;
      else if (/^(off|false|no|disarmed|0)$/i.test(String(target).trim())) on = false;
      else throw new DeviceError('invalid', `${this.path} is On or Off, not ${JSON.stringify(target)}`);
      await this.writeNormalized(on ? 1 : 0);
    });
  }

  toggle() { return this._change('toggle', () => this.writeNormalized(this.on ? 0 : 1)); }
  nudge() { return Promise.reject(new DeviceError('invalid', `${this.path} is a switch; use toggle or setTo`)); }
  resetToDefault() { return Promise.reject(new DeviceError('invalid', `${this.path} has no default`)); }
}
