// Read and write controls on tracks, buses and inserts in the focused LUNA session.
import { Luna } from '../sdk.js';
import { DeviceError, asDeviceError } from './errors.js';
import { READ_ONLY, gateOverride } from './gate.js';
import { SmartControl, PropertySwitch } from './control.js';
import { pluginInfo, slugify } from './plugins.js';
import { bypassedFrom } from './plugin-bypass.js';

// Properties the layer reads. Filtering keeps recursive reads small over Wi-Fi and keeps out
// large blobs (plug-in state) the layer never uses.
const PROPS = [
  'name', 'string_value', 'normalized_value', 'string_values', 'discrete', 'num_steps', 'control_type', 'units',
  'initialized', 'plugin_id', 'plugin_name', 'bypass_control', 'bypass_control_active_low', 'enabled',
].join(',');

const quiet = () => {};

export class UanetDevice {
  /** A WebSocket port or injected SDK port supplies the session tree. */
  constructor({
    id, name, product, url, parts = [], discoverParts = null, openPort = null, gate = READ_ONLY, features = {},
    WebSocket = globalThis.WebSocket, settleMs = 0, idleMs = 15000, requestTimeoutMs = 4000, undo = 'recorded', notes = [],
    presence = null, probeTimeoutMs = 1500, hideEmptySlots = false, switchProps = [],
    pathsFromNames = false, describeDevice = null, deviceMethods = {}, deviceUndo = {}, realValue = null,
  }) {
    this.id = id;
    this.name = name;
    this.product = product;
    this.url = url;
    this.parts = parts;
    this.discoverParts = discoverParts;
    this.openPort = openPort;
    this._gate = gate;
    this.features = { resetToDefault: false, ...features };
    this.WebSocket = WebSocket;
    this.settleMs = settleMs;
    this.idleMs = idleMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.undoMode = undo;
    this.notes = notes;
    this._session = null;
    this._active = 0;
    this._idle = null;
    this._catalog = new Map(); // plugin id -> catalogue name
    this.presence = presence;
    this.hideEmptySlots = hideEmptySlots;
    this.switchProps = switchProps; // node properties that may be written as switches (LUNA record arm)
    this.pathsFromNames = pathsFromNames;
    this.realValue = realValue; // (enginePath) => { unit } for a control whose real_value is its displayed number, else null
    this.describeDevice = describeDevice; // async (session) => extra device-level state for browse
    this.deviceMethods = deviceMethods; // { name: async (session, args) => result } run on the device node
    this.deviceUndo = deviceUndo; // { name: async (device, undoData) => { restored, failed } } for those results
    this.probeTimeoutMs = probeTimeoutMs;
    // Last known availability: updated by every probe and every connection attempt, so the
    // studio can answer "what is online" without waiting on devices that are not.
    this.availability = { available: null, checkedAt: null };
    this.response = { responsive: null, checkedAt: null };
    this._probing = null;
  }

  /** The write rules: the profile's gate, or inside an agent script the script's (gate.js). */
  get gate() { return gateOverride(this) ?? this._gate; }
  set gate(g) { this._gate = g; }

  _mark(available, error, detail = {}) {
    this.availability = { available, checkedAt: new Date().toISOString(), ...detail, ...(error ? { error } : {}) };
  }

  _responseFailure(cause) {
    const error = asDeviceError(cause);
    if (error.code === 'timeout' || error.code === 'unavailable') {
      this.response = { responsive: false, checkedAt: new Date().toISOString(), error: error.message };
      this._mark(false, error.message);
    }
    return error;
  }

  descriptor() {
    return {
      id: this.id,
      name: this.name,
      product: this.product,
      connection: { protocol: 'uanet', url: this.url },
      parts: this.parts.map((p) => ({ path: `${this.id}/${p.id}`, name: p.name })), // last known, for discovered parts
      safety: this.gate.description,
      undo: this.undoMode,
      notes: this.notes,
    };
  }

  // ---- connection ---------------------------------------------------------------------------

  async session(fn) {
    if (!this._session) {
      this._session = this._open();
      this._session.catch(() => { this._session = null; });
    }
    let s;
    try {
      s = await this._session;
    } catch (e) {
      // The SDK's NotRunning text talks about LUNA; say what actually happened.
      const why = e?.code === 'not_running' ? `no answer at ${this.url}` : e.message;
      const err = new DeviceError('unavailable', `${this.name} is not reachable (${why})`);
      this._mark(false, err.message);
      this.response = { responsive: false, checkedAt: new Date().toISOString(), error: err.message };
      throw err;
    }
    this._active++;
    clearTimeout(this._idle);
    try {
      const result = await fn(s);
      // Device browse intentionally returns partial descriptions after failed reads. Those
      // are useful results, but not evidence that the failed engine request recovered.
      if (!result?.stateError && !result?.parts?.some((part) => part.error)) {
        this.response = { responsive: true, checkedAt: new Date().toISOString() };
        this._mark(true);
      }
      return result;
    } catch (e) {
      throw this._responseFailure(e);
    } finally {
      this._active--;
      if (this._active === 0) {
        this._idle = setTimeout(() => this.close(), this.idleMs);
        this._idle.unref?.();
      }
    }
  }

  async _open() {
    let port;
    if (this.openPort) {
      port = await this.openPort();
    } else {
      port = new Luna.WebSocketPort({
        url: this.url, WebSocket: this.WebSocket, heartbeat: false, reconnect: false,
        requestTimeoutMs: this.requestTimeoutMs, log: quiet,
      });
      await port.open();
    }
    // Quirk: Luna.connect labels any injected port "mock"; label it with the device instead.
    const client = await Luna.connect({ port_: port, engine: this.id });
    const s = { port, client };
    port.onStatus((st) => {
      if ((st === 'disconnected' || st === 'closed') && this._session) {
        this._session.then((cur) => { if (cur === s) this._session = null; }, () => {});
      }
    });
    return s;
  }

  async close() {
    clearTimeout(this._idle);
    const pending = this._session;
    this._session = null;
    if (!pending) return;
    try {
      const s = await pending;
      for (const p of s.extraPorts || []) await p.close(); // ports a profile opened beside the main one
      await s.client.close();
    } catch {}
  }

  /**
   * Check availability now, waiting at most probeTimeoutMs. Uses the profile's presence check
   * when it has one (no connection opened); otherwise opens the device and reads its root. A
   * connection still opening when the time is up carries on, and marks the device available
   * if it succeeds. Concurrent probes share one check. Never throws.
   */
  probe({ timeoutMs = this.probeTimeoutMs } = {}) {
    if (this._probing) return this._probing;
    const check = this.presence
      ? this.presence()
      : this.session(async (s) => {
          const root = await s.port.get('/', { properties: false, commands: false });
          return { available: true, detail: { url: this.url, roots: (root?.children || []).map((c) => c.path) } };
        });
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ available: false, error: `${this.name} did not answer within ${timeoutMs} ms` }), timeoutMs);
    });
    this._probing = Promise.race([check.catch((e) => ({ available: false, error: e.message })), timeout])
      .then((r) => {
        // USB enumeration proves attachment, not that the engine answers. Keep an observed
        // response failure until an actual device operation succeeds, with its own timestamp.
        if (this.presence) {
          r = { ...r, present: r.available };
          if (r.present && this.response.responsive === false) r = { ...r, available: false, error: this.response.error };
        }
        this._mark(r.available, r.error, this.presence ? { present: r.present } : {});
        return r;
      })
      .finally(() => { clearTimeout(timer); this._probing = null; });
    return this._probing;
  }

  // ---- writing ------------------------------------------------------------------------------

  /**
   * The only place a device value is written. Every caller (setTo steps, nudge, toggle, undo,
   * snapshot recall) arrives here, and the gate is checked here, so nothing bypasses it.
   *
   * The SDK brackets each write so LUNA can record it in undo history.
   */
  async writeNormalized(s, enginePath, n, readablePath = enginePath) {
    const driven = this.drivenRule(enginePath, readablePath);
    if (driven) throw new DeviceError('invalid', `${readablePath} is driven by ${driven.drivenBy}, not writable: ${driven.note}`);
    this.gate.assert(enginePath, readablePath);
    if (typeof n !== 'number' || !(n >= 0 && n <= 1)) throw new DeviceError('invalid', `normalized value must be 0..1, got ${n}`);
    await new Luna.Control(s.client, enginePath).normalized.set(n);
    if (this.settleMs) await new Promise((r) => setTimeout(r, this.settleMs));
  }

  /**
   * Write a control's value in its own units (real_value) through the SDK: touch-bracketed, so
   * LUNA records it as one undo step, like a normalized 'sdk' write. Only for controls the
   * profile's realValue rule names, whose real_value is the number they display.
   */
  async writeReal(s, enginePath, real, readablePath = enginePath) {
    const driven = this.drivenRule(enginePath, readablePath);
    if (driven) throw new DeviceError('invalid', `${readablePath} is driven by ${driven.drivenBy}, not writable: ${driven.note}`);
    this.gate.assert(enginePath, readablePath);
    if (!this.realValue?.(enginePath)) throw new DeviceError('invalid', `${readablePath} has no verified value-in-units write`);
    if (typeof real !== 'number' || !Number.isFinite(real)) throw new DeviceError('invalid', `value must be a finite number, got ${real}`);
    await new Luna.Control(s.client, enginePath).real.set(real);
    if (this.settleMs) await new Promise((r) => setTimeout(r, this.settleMs));
  }

  /**
   * A parameter the device drives itself (writes to it never take), as { drivenBy, note }, or
   * null. Such a control shows writable: false with drivenBy in browse, and a write fails fast
   * with code invalid (drivenRefusal says how to reach the wanted value). None by default.
   */
  drivenRule(enginePath, readablePath) { return null; } // eslint-disable-line no-unused-vars

  /** The error for a write to a driven control (`wanted`: the requested value, when known). */
  async drivenRefusal(s, control, rule, wanted) { // eslint-disable-line no-unused-vars
    return new DeviceError('invalid', `${control.path} is driven by ${rule.drivenBy}, not writable: ${rule.note}`);
  }

  // ---- reading the tree ---------------------------------------------------------------------

  /**
   * Read one part and build its controls and effect slots. By default the whole part is read
   * in one recursive get. A part with `folders` (LUNA tracks and buses, which also
   * carry automation, playlists and parts) is read in targeted gets instead: the node's own
   * `props`, each control folder two levels deep, and the effect slots down to their controls.
   */
  async _loadPart(s, part) {
    const store = s.client.store;
    const folders = part.folders || ['controls'];
    if (part.folders) {
      const own = ['name', ...(part.props || []), ...(part.switches || []).map((w) => w.prop)].join(',');
      await store.load(part.path, { flatvalue: true, commands: false, children: false, propfilter: own });
      for (const f of folders) await store.load(`${part.path}/${f}`, { levels: 2, flatvalue: true, propfilter: PROPS, commands: false });
      await store.load(`${part.path}/effects`, { levels: 4, flatvalue: true, propfilter: PROPS, commands: false });
    } else {
      await store.load(part.path, { recursive: true, flatvalue: true, propfilter: PROPS, commands: false });
    }
    const list = folders.map((f) => ({ path: f, prefix: '' }));
    if (part.sends) {
      // Sends are outputs/send_N, each with its own gain/pan/mute: readable as send-<N+1>-gain.
      await store.load(`${part.path}/outputs`, { flatvalue: true, properties: false, commands: false });
      for (const out of store.children(`${part.path}/outputs`).value || []) {
        const m = /^send_(\d+)$/.exec(out);
        if (!m) continue;
        await store.load(`${part.path}/outputs/${out}/controls`, { levels: 2, flatvalue: true, propfilter: PROPS, commands: false });
        list.push({ path: `outputs/${out}/controls`, prefix: `send-${Number(m[1]) + 1}-` });
      }
    }
    const controls = [];
    const seen = new Set();
    for (const f of list) {
      for (const id of store.children(`${part.path}/${f.path}`).value || []) {
        if (isGhost(store, `${part.path}/${f.path}/${id}`)) continue;
        let readable = `${f.prefix}${this._readableId(store, `${part.path}/${f.path}/${id}`, id)}`;
        if (seen.has(readable)) readable = `${f.prefix}${slugify(id)}`;
        if (seen.has(readable)) continue;
        seen.add(readable);
        controls.push(this._control(s, part, null, id, `${part.path}/${f.path}`, readable));
      }
    }
    for (const sw of part.switches || []) {
      controls.push(new PropertySwitch(this, s, { nodePath: part.path, prop: sw.prop, path: `${this.id}/${part.id}/${sw.id}`, id: sw.id, name: sw.name }));
    }
    const slots = store.children(`${part.path}/effects`).value || [];
    const effects = [];
    const taken = new Map();
    for (const slot of slots) {
      const enginePath = `${part.path}/effects/${slot}`;
      const pluginId = store.cell(enginePath, 'plugin_id').value || null;
      if (!pluginId && this.hideEmptySlots) continue;
      const name = pluginId ? await this._pluginName(s, pluginId, store.cell(enginePath, 'plugin_name').value) : `Empty slot ${slot}`;
      let slug = pluginId ? slugify(name) : `slot-${slugify(slot)}`;
      const n = (taken.get(slug) || 0) + 1;
      taken.set(slug, n);
      if (n > 1) slug = `${slug}-${n}`;
      const effect = { kind: 'effect', id: slug, slot, name, pluginId, enginePath, path: `${this.id}/${part.id}/${slug}` };
      // Bypass from the plug-in's own bypass control, as the bypass step reads it (plugin-bypass.js).
      const bypassName = pluginId ? store.cell(enginePath, 'bypass_control').value : null;
      const bypassPath = `${enginePath}/controls/${bypassName}`;
      const bypassed = bypassName ? bypassedFrom(bypassName, store.cell(bypassPath, 'normalized_value').value, store.cell(bypassPath, 'string_value').value) : null;
      if (bypassed !== null) effect.bypassed = bypassed;
      const used = new Set();
      effect.controls = (store.children(`${enginePath}/controls`).value || [])
        .filter((id) => !isGhost(store, `${enginePath}/controls/${id}`))
        .map((id) => {
          let readable = this._readableId(store, `${enginePath}/controls/${id}`, id);
          if (used.has(readable)) readable = slugify(id);
          used.add(readable);
          return this._control(s, part, effect, id, `${enginePath}/controls`, readable);
        });
      effects.push(effect);
    }
    const state = part.props ? Object.fromEntries(part.props.map((k) => [k, store.cell(part.path, k).value ?? null])) : null;
    return { kind: 'part', id: part.id, name: part.name, enginePath: part.path, path: `${this.id}/${part.id}`, controls, effects, ...(state ? { state } : {}) };
  }

  /**
   * The readable path segment for a control: its engine id, or (for devices that label their
   * controls the way the user sees them, like LUNA's "Volume" for `gain`) its display name. The
   * other form stays accepted as an alias when resolving a path.
   */
  _readableId(store, controlPath, controlId) {
    if (this.pathsFromNames) {
      const name = slugify(store.cell(controlPath, 'name').value);
      if (name) return name;
    }
    return slugify(controlId);
  }

  _control(s, part, effect, controlId, folderPath, readableId = slugify(controlId)) {
    const base = folderPath || `${effect ? effect.enginePath : part.path}/controls`;
    const path = `${effect ? effect.path : `${this.id}/${part.id}`}/${readableId}`;
    return new SmartControl(this, s, { enginePath: `${base}/${controlId}`, path, controlId, pluginId: effect?.pluginId ?? null });
  }

  async _pluginName(s, pluginId, reported) {
    const known = pluginInfo(pluginId)?.name;
    if (known) return known;
    if (reported) return reported;
    if (!this._catalog.has(pluginId)) {
      let name = null;
      try {
        const node = await s.port.get(`/plugins/${pluginId}`, { flatvalue: true, propfilter: 'name', children: false, commands: false });
        name = node?.properties?.name || null;
      } catch {}
      this._catalog.set(pluginId, name);
    }
    return this._catalog.get(pluginId) || pluginId;
  }

  /** The parts, discovered from the tree when the profile asks for it (cached per connection). */
  async _parts(s) {
    if (!this.discoverParts) return this.parts;
    if (!s.parts) {
      s.parts = await this.discoverParts(s);
      this.parts = s.parts;
    }
    return s.parts;
  }

  _findPart(parts, seg) {
    return parts.find((p) => p.id === seg || slugify(p.name) === seg) || null;
  }

  /** Resolve readable segments (after the device id) inside an open session. */
  async _resolve(s, segs) {
    if (segs.length === 0) return { kind: 'device' };
    const parts = await this._parts(s);
    const partDef = this._findPart(parts, segs[0]);
    if (!partDef) throw new DeviceError('not_found', `${this.id} has no part "${segs[0]}" (parts: ${parts.map((p) => p.id).join(', ')})`);
    const part = await this._loadPart(s, partDef, { segments: segs });
    if (segs.length === 1) return { kind: 'part', part };
    // Exact readable segment first; then the other spellings (engine id, display name, and for
    // sends the prefixed engine id like send-1-gain) as aliases.
    const matchControl = (list, seg) => list.find((c) => c.path.split('/').pop() === seg)
      || list.find((c) => slugify(c.controlId) === seg || c.controlId === seg || slugify(c.sdk.name.value) === seg)
      || list.find((c) => { const m = /^(send-\d+-)(.+)$/.exec(seg); return m && c.path.split('/').pop().startsWith(m[1]) && slugify(c.controlId) === m[2]; });
    const effect = part.effects.find((e) => e.id === segs[1] || e.slot === segs[1]);
    if (effect) {
      if (segs.length === 2) return { kind: 'effect', part, effect };
      const control = matchControl(effect.controls, segs[2]);
      if (!control || segs.length > 3) throw new DeviceError('not_found', `${effect.path} has no control "${segs.slice(2).join('/')}"`);
      return { kind: 'control', part, effect, control };
    }
    const control = matchControl(part.controls, segs[1]);
    if (!control && segs.length === 2 && segs[1] === 'preamp-gain') {
      throw new DeviceError('not_available', 'LUNA does not expose a preamp gain control on this track. Physical input gain is controlled in Console or on the audio interface.');
    }
    if (!control || segs.length > 2) throw new DeviceError('not_found', `${part.path} has no effect or control "${segs.slice(1).join('/')}"`);
    return { kind: 'control', part, control };
  }

  // ---- the ops ------------------------------------------------------------------------------

  browse(segs = [], { range = false } = {}) {
    return this.session(async (s) => {
      const node = await this._resolve(s, segs);
      if (node.kind === 'device') {
        const parts = [];
        for (const p of await this._parts(s)) {
          try {
            parts.push(summarizePart(await this._loadPart(s, p)));
          } catch (e) {
            this._responseFailure(e);
            parts.push({ path: `${this.id}/${p.id}`, name: p.name, error: e.message });
          }
        }
        let extra = {};
        if (this.describeDevice) {
          try { extra = await this.describeDevice(s); } catch (e) { this._responseFailure(e); extra = { stateError: e.message }; }
        }
        return { kind: 'device', path: this.id, ...this.descriptor(), ...(s.deviceInfo || {}), ...extra, parts, methods: ['snapshot', 'undo', ...Object.keys(this.deviceMethods)] };
      }
      if (node.kind === 'part') return describePart(node.part);
      if (node.kind === 'effect') {
        const out = describeEffect(node.effect);
        // Use these already-resolved handles. Looking up every control again reloads
        // the entire part and can observe a different plug-in after an external edit.
        if (range) {
          out.controls = await Promise.all(node.effect.controls.map(async (control) => {
            const state = control.state();
            return { ...state, range: !state.options && control.range ? await control.range() : null };
          }));
        }
        return out;
      }
      return { kind: 'control', ...node.control.state(), enginePath: node.control.enginePath, in: node.effect?.path ?? node.part.path,
        ...(range ? { range: node.control.range ? await node.control.range() : null } : {}) };
    });
  }

  call(segs, method, args = {}) {
    return this.session(async (s) => {
      const node = await this._resolve(s, segs);
      if (node.kind === 'device' && Object.hasOwn(this.deviceMethods, method)) {
        const r = await this.deviceMethods[method](s, args);
        return { ...r, path: this.id, method, device: this.id };
      }
      if (node.kind !== 'control') {
        throw new DeviceError('invalid', `${[this.id, ...segs].join('/')} is a ${node.kind}; methods run on controls`);
      }
      const c = node.control;
      const change = await dispatch(c, method, args);
      return { ...change, enginePath: c.enginePath, device: this.id };
    });
  }

  /** The part definitions (discovered ones read fresh): [{ id, name, path, kind?, switches? }]. */
  listParts() {
    return this.session((s) => this._parts(s));
  }

  /** Drop the discovered parts so the next path resolves against the session as it is now (after a
   * track was created, renamed or removed). No-op when nothing is open or parts are fixed. */
  async forgetParts() {
    if (!this._session || !this.discoverParts) return;
    try { (await this._session).parts = null; } catch {}
  }

  /** Every node, flattened, for search. */
  nodes() {
    return this.session(async (s) => {
      const out = [];
      for (const p of await this._parts(s)) {
        const part = await this._loadPart(s, p);
        out.push({ kind: 'part', path: part.path, name: part.name });
        for (const c of part.controls) out.push({ kind: 'control', ...pick(c.state()), id: c.controlId });
        for (const e of part.effects) {
          out.push({ kind: 'effect', path: e.path, name: e.name, plugin: e.pluginId });
          for (const c of e.controls) out.push({ kind: 'control', ...pick(c.state()), id: c.controlId, effect: e.name });
        }
      }
      return out;
    });
  }

  /** Every writable control's position, plus which plug-in sits in each slot, for snapshots. */
  capture() {
    return this.session(async (s) => {
      const controls = {};
      const plugins = {};
      for (const p of await this._parts(s)) {
        const part = await this._loadPart(s, p);
        const all = [...part.controls];
        for (const e of part.effects) { plugins[e.enginePath] = e.pluginId; all.push(...e.controls); }
        for (const c of all) {
          if (!c.writable) continue;
          const v = c.snapshot();
          if (typeof v.normalized === 'number') controls[c.enginePath] = { path: c.path, ...v };
        }
      }
      return { controls, plugins };
    });
  }

  /**
   * Write saved positions back. Skips controls whose slot now holds a different plug-in and
   * controls already at the saved position; reports exactly what applied and what did not.
   */
  restore({ controls, plugins = {} }, { tolerance = 1e-4, deadline = null } = {}) {
    return this.session(async (s) => {
      const now = await this.capture();
      const result = { applied: [], unchanged: 0, skipped: [], failed: [] };
      const entries = Object.entries(controls);
      for (const [i, [enginePath, saved]] of entries.entries()) {
        if (deadline && Date.now() >= deadline) {
          // Out of time: stop between writes; what applied so far is reported and undoable.
          result.stopped = { reason: 'time limit', notReached: entries.length - i };
          break;
        }
        const slot = enginePath.includes('/effects/') ? enginePath.slice(0, enginePath.indexOf('/controls/')) : null;
        if (slot && slot in plugins && now.plugins[slot] !== plugins[slot]) {
          result.skipped.push({ path: saved.path, reason: 'slot holds a different plug-in now' });
          continue;
        }
        const cur = now.controls[enginePath];
        if (!cur) { result.skipped.push({ path: saved.path, reason: 'control not found or not writable' }); continue; }
        if (Math.abs(cur.normalized - saved.normalized) <= tolerance) { result.unchanged++; continue; }
        try {
          const after = await this._writeAndRead(s, enginePath, saved.normalized, saved.path);
          result.applied.push({ path: saved.path, enginePath, before: { display: cur.display, normalized: cur.normalized }, after });
        } catch (e) {
          result.failed.push({ path: saved.path, error: e.message });
        }
      }
      return result;
    });
  }

  /** Write one position back (undo) and report what the control shows afterwards. */
  restoreOne(enginePath, normalized, readablePath) {
    return this.session((s) => this._writeAndRead(s, enginePath, normalized, readablePath));
  }

  /** Fresh read of one control: { display, normalized }. */
  readOne(enginePath, readablePath) {
    return this.session(async (s) => {
      const c = this._controlAt(s, enginePath, readablePath);
      await c.refresh();
      return c.snapshot();
    });
  }

  async _writeAndRead(s, enginePath, normalized, readablePath) {
    return this._controlAt(s, enginePath, readablePath).writeNormalized(normalized);
  }

  /** A control object for an engine path: a property switch when the path ends in one. */
  _controlAt(s, enginePath, readablePath) {
    const i = enginePath.lastIndexOf('/');
    const prop = enginePath.slice(i + 1);
    if (this.switchProps.includes(prop)) {
      return new PropertySwitch(this, s, { nodePath: enginePath.slice(0, i), prop, path: readablePath, id: prop, name: prop });
    }
    return new SmartControl(this, s, { enginePath, path: readablePath, controlId: prop });
  }
}

function pick(state) {
  const { path, name, display, writable } = state;
  return { path, name, display, writable };
}

function summarizePart(part) {
  return {
    path: part.path,
    name: part.name,
    controls: part.controls.map((c) => `${c.sdk.name.value ?? c.controlId} ${c.sdk.display.value ?? ''}`.trim()),
    effects: part.effects.map((e) => e.name),
  };
}

// A plug-in parameter left behind when its slot was cleared has `initialized: null` (LUNA SDK
// fact 86); devices that do not report `initialized` at all are unaffected.
function isGhost(store, controlPath) {
  return store.cell(controlPath, 'initialized').value === null;
}

function describePart(part) {
  return {
    kind: 'part',
    path: part.path,
    name: part.name,
    enginePath: part.enginePath,
    ...(part.state ? { state: part.state } : {}),
    controls: part.controls.map((c) => c.state()),
    effects: part.effects.map((e) => ({ path: e.path, name: e.name, plugin: e.pluginId, slot: e.slot, ...(e.bypassed !== undefined ? { bypassed: e.bypassed } : {}), controls: e.controls.length })),
  };
}

function describeEffect(e) {
  return { kind: 'effect', path: e.path, name: e.name, plugin: e.pluginId, slot: e.slot, enginePath: e.enginePath, ...(e.bypassed !== undefined ? { bypassed: e.bypassed } : {}), controls: e.controls.map((c) => c.state()) };
}

async function dispatch(c, method, args) {
  switch (method) {
    case 'setTo': {
      const v = args.value ?? args.target ?? (args.normalized !== undefined ? { normalized: args.normalized } : undefined);
      if (v === undefined) throw new DeviceError('invalid', 'setTo needs args.value (a display value like "35 %") or args.normalized');
      return c.setTo(v, { tolerance: args.tolerance });
    }
    case 'nudge': {
      const by = args.by ?? args.delta ?? args.value;
      if (by === undefined) throw new DeviceError('invalid', 'nudge needs args.by, e.g. "+2 dB" or -1 (steps)');
      return c.nudge(by);
    }
    case 'toggle': return c.toggle();
    case 'resetToDefault': return c.resetToDefault();
    case 'read': return { path: c.path, method: 'read', ...(await c.refresh()) };
    case 'range': return { path: c.path, method: 'range', range: c.range ? await c.range() : null };
    default: throw new DeviceError('invalid', `unknown method ${method}; controls support ${['read', ...c.methods()].join(', ')}`);
  }
}
