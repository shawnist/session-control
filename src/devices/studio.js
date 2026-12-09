import fs from 'node:fs';
import path from 'node:path';
import { runCalls } from '../script/ports.js';
import { ScriptRunner } from '../script/run.js';
import { DeviceError, asDeviceError } from './errors.js';
import { reference } from './reference.js';

export class Studio {
  constructor({ devices = [], snapshotFile = null, historyLimit = 200, log = () => {}, staleMs = 30_000 } = {}) {
    this.staleMs = staleMs;
    this.devices = new Map();
    for (const d of devices) this.add(d);
    this.history = [];
    this.historyLimit = historyLimit;
    this.snapshots = new SnapshotStore(snapshotFile);
    this.log = log;
    this._seq = 0;
    this._deviceChangeListeners = new Set();
  }

  op(name, params = {}, ctx = {}) {
    switch (name) {
      case 'browse': return this.browse(params);
      case 'call': return this.call(params, ctx);
      case 'search': return this.search(params);
      case 'undo': return this.undo(params, ctx);
      case 'snapshot': return this.snapshot(params, ctx);
      case 'reference': return this.reference(params);
      case 'run':
        if (!this.scripts) return Promise.reject(new DeviceError('not_allowed', 'scripts are off on this connector'));
        return this.scripts.run(params, ctx);
      case 'api':
        // Declaration lookup only (nothing runs), so it answers even where scripts are off.
        return (this.scripts || this.lookup || (this.lookup = new ScriptRunner({ studio: this }))).api(params);
      case 'port': {
        const d = this.device(params.device);
        if (!d) return Promise.reject(new DeviceError('not_found', `no device "${params.device}" on this connector; it has ${[...this.devices.keys()].join(', ')}`));
        return runCalls(d, params.calls).then((results) => ({ device: d.id, results }));
      }
      default: return Promise.reject(new DeviceError('invalid', `unknown op ${name}`));
    }
  }

  add(device) { this.devices.set(device.id, device); return device; }
  device(id) { return this.devices.get(id) || null; }

  /** Invalidation hints, never a replacement for device readback. Raw ports, front-panel
   * edits and external clients bypass these notices, so observers still need periodic reads. */
  onDeviceChange(listener) {
    if (typeof listener !== 'function') throw new TypeError('device change listener must be a function');
    this._deviceChangeListeners.add(listener);
    return () => this._deviceChangeListeners.delete(listener);
  }

  notifyDeviceChange({ deviceId, slotId, controlId, enginePath, confirmed = false }) {
    if (!this._deviceChangeListeners.size) return;
    const event = Object.freeze({ deviceId, ...(slotId ? { slotId } : {}),
      ...(controlId ? { controlId } : {}),
      ...(typeof enginePath === 'string' ? { enginePath } : {}), confirmed: confirmed === true });
    // Deliver after the command's promise settles, never await a display or let its
    // exception/rejected promise change the hardware command's result.
    const listeners = [...this._deviceChangeListeners];
    setImmediate(() => {
      for (const listener of listeners) {
        if (!this._deviceChangeListeners.has(listener)) continue;
        try { Promise.resolve(listener(event)).catch(() => {}); } catch {}
      }
    });
  }

  /** Observe a direct binding write without changing its undo ownership. */
  notifyDeviceResult(deviceId, change) {
    if (change.changed === false || change.unchanged === true) return;
    this.notifyDeviceChange({ deviceId, enginePath: change.enginePath, confirmed: confirmedReadback(change) });
  }

  _split(p) {
    if (typeof p !== 'string') p = '';
    const segs = p.split('/').map((x) => x.trim()).filter(Boolean);
    if (segs.length === 0) return { device: null, segs };
    const device = this.device(segs[0]);
    if (!device) throw new DeviceError('not_found', `no device "${segs[0]}" (devices: ${[...this.devices.keys()].join(', ') || 'none'})`);
    return { device, segs: segs.slice(1) };
  }

  async browse({ path: p = '', range = false } = {}) {
    const { device, segs } = this._split(p);
    if (!device) {
      // Last known availability: probe (briefly, all devices at once) what was never checked or
      // is cheap to check; refresh stale network entries in the background instead of waiting.
      const devices = await Promise.all([...this.devices.values()].map(async (d) => {
        let a = d.availability;
        if (a.available === null || d.presence) {
          await d.probe();
          a = d.availability;
        } else if (Date.now() - Date.parse(a.checkedAt) > this.staleMs) {
          d.probe();
        }
        return {
          path: d.id, name: d.name, product: d.product, available: a.available, checkedAt: a.checkedAt,
          ...(a.error ? { error: a.error } : {}),
          ...(typeof a.present === 'boolean' ? { present: a.present } : {}),
          ...(d.response ? { response: d.response } : {}), parts: d.descriptor().parts,
        };
      }));
      return { kind: 'studio', path: '', devices, methods: ['search', 'undo', 'snapshot', 'reference'] };
    }
    return device.browse(segs, { range });
  }

  async call({ path: p, method, args = {} } = {}, { actor = null } = {}) {
    if (!p) throw new DeviceError('invalid', 'call needs a path, e.g. "luna/vocal/volume"');
    if (!method) throw new DeviceError('invalid', 'call needs a method, e.g. "setTo"');
    const { device, segs } = this._split(p);
    if (!device) throw new DeviceError('invalid', 'call needs a control path');
    let change;
    try {
      change = await device.call(segs, method, args || {});
    } catch (error) {
      // Generic adapters do not all identify the write stage. An unsuccessful mutation
      // conservatively invalidates; confirmed:false makes no claim that a write occurred.
      if (method !== 'read' && error?.detail?.outcome !== 'not_applied') {
        this.notifyDeviceChange({ deviceId: device.id, confirmed: false });
      }
      throw error;
    }
    if (method !== 'read' && change.changed !== false) {
      this.notifyDeviceResult(device.id, change);
    }
    if (Array.isArray(change.changes)) {
      // A preset load moves many controls: one undo step puts them all back.
      if (change.changes.length) this._record({ actor, label: `${method} ${change.preset ? `"${change.preset}" ` : ''}${change.path}`, changes: change.changes });
    } else if (method !== 'read' && changed(change)) {
      this._record({ actor, label: `${method} ${change.path}`, changes: [change] });
    }
    return change;
  }

  async search({ query, device: only } = {}) {
    if (!query || typeof query !== 'string') throw new DeviceError('invalid', 'search needs a query');
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const results = [];
    const unreachable = [];
    for (const d of this.devices.values()) {
      if (only && d.id !== only) continue;
      let nodes;
      try { nodes = await d.nodes(); } catch (e) { unreachable.push({ device: d.id, error: e.message }); continue; }
      for (const n of nodes) {
        const hay = [n.path, n.name, n.id, n.effect, n.plugin].filter(Boolean).join(' ').toLowerCase().replace(/[-_]/g, ' ');
        if (words.every((w) => hay.includes(w.replace(/[-_]/g, ' ')))) results.push(n);
      }
    }
    return { query, results: results.slice(0, 50), truncated: results.length > 50, ...(unreachable.length ? { unreachable } : {}) };
  }

  /** Undo the last `steps` recorded changes, newest first. */
  async undo({ steps = 1 } = {}, { actor = null } = {}) {
    const n = Math.max(1, Math.min(Number(steps) || 1, this.history.length));
    if (this.history.length === 0) return { undone: [], remaining: 0, note: 'nothing to undo' };
    const undone = [];
    // LUNA entries belong to the session they were made in; after a session change they cannot be
    // replayed, so they are dropped and reported as skipped rather than failing the undo.
    const luna = this.device('luna');
    let currentSession = null;
    if (luna) { try { currentSession = (await luna.session()).deviceInfo?.session?.uid ?? null; } catch { currentSession = null; } }
    const sessionOf = (entry) => { const uids = new Set((entry.changes || []).map((c) => /\/sessions\/([^/]+)\//.exec(c.enginePath || '')?.[1]).filter(Boolean)); return uids.size === 1 ? [...uids][0] : null; };
    for (let i = 0; i < n && this.history.length; i++) {
      const entry = this.history[this.history.length - 1];
      const from = sessionOf(entry);
      if (from && currentSession && from !== currentSession) {
        this.history.pop();
        undone.push({ label: entry.label, skipped: 'made in another LUNA session, which is no longer open', complete: false });
        i--; // not one of the n asked for
        if (!this.history.length) break;
        continue;
      }
      const { restored, failed, unrestorable = [] } = entry.revert
        ? await entry.revert().catch((e) => ({ restored: [], failed: [{ path: entry.label, error: e.message }] }))
        : await this._restore(entry.changes);
      if (failed.length) {
        // Keep the entry so the undo can be retried; report exactly what took.
        undone.push({ label: entry.label, restored, failed, ...(unrestorable.length ? { unrestorable } : {}), complete: false });
        break;
      }
      const index = this.history.indexOf(entry);
      if (index >= 0) this.history.splice(index, 1);
      if (unrestorable.length) {
        // Nothing to put back (a MIDI value never known): retrying cannot help, so the step is
        // dropped and the result says plainly what was not restored.
        undone.push({ label: entry.label, restored, unrestorable, complete: false, note: `could not undo ${unrestorable.map((u) => `${u.path}: ${u.reason}`).join('; ')}` });
        continue;
      }
      undone.push({ label: entry.label, restored, complete: true });
    }
    this.log(`undo by ${actor || '?'}: ${undone.map((u) => u.label).join('; ')}`);
    return { undone, remaining: this.history.length };
  }

  /**
   * Write recorded values back, newest first, then read every one again and re-write any that
   * did not hold. Some plug-in controls depend on each other.
   */
  async _restore(changes, passes = 3) {
    const targets = [...changes].reverse().filter((c) => typeof c.before?.normalized === 'number');
    const now = new Map();
    const failed = [];
    let pending = targets;
    for (let pass = 0; pass < passes && pending.length; pass++) {
      for (const c of pending) {
        try {
          await this.device(c.device).restoreOne(c.enginePath, c.before.normalized, c.path);
          this.notifyDeviceChange({ deviceId: c.device, enginePath: c.enginePath, confirmed: false });
        } catch (e) {
          this.notifyDeviceChange({ deviceId: c.device, confirmed: false });
          failed.push({ path: c.path, error: e.message });
          return { restored: [], failed };
        }
      }
      pending = [];
      for (const c of targets) {
        const v = await this.device(c.device).readOne(c.enginePath, c.path).catch((e) => ({ error: e.message }));
        now.set(c, v);
        if (v.error || v.normalized !== c.before.normalized) pending.push(c);
      }
    }
    for (const c of pending) {
      const v = now.get(c);
      failed.push({ path: c.path, error: v?.error || `did not hold: shows ${v?.display} (wanted ${c.before.display})` });
    }
    const restored = targets.filter((c) => !pending.includes(c))
      .map((c) => ({ path: c.path, was: c.after?.display ?? null, now: now.get(c)?.display ?? null, target: c.before.display }));
    return { restored, failed };
  }


  async snapshot({ action, name, device: only } = {}, { actor = null } = {}) {
    if (action === 'list') return { snapshots: this.snapshots.list() };
    if (!name || typeof name !== 'string') throw new DeviceError('invalid', `snapshot ${action || ''} needs a name`.trim());
    if (action === 'save') {
      const devices = {};
      const skipped = [];
      for (const d of this.devices.values()) {
        if (only && d.id !== only) continue;
        try {
          const cap = await d.capture();
          if (Object.keys(cap.controls).length) devices[d.id] = cap;
        } catch (e) {
          skipped.push({ device: d.id, error: e.message });
        }
      }
      if (Object.keys(devices).length === 0) throw new DeviceError('unavailable', `nothing to snapshot${skipped.length ? `: ${skipped.map((s) => `${s.device} ${s.error}`).join('; ')}` : ''}`);
      const snap = { name, at: new Date().toISOString(), actor, devices };
      this.snapshots.put(snap);
      return { saved: summarize(snap), ...(skipped.length ? { skipped } : {}) };
    }
    if (action === 'recall') {
      const snap = this.snapshots.get(name);
      if (!snap) throw new DeviceError('not_found', `no snapshot "${name}"`);
      const results = {};
      const changes = [];
      for (const [id, cap] of Object.entries(snap.devices)) {
        if (only && id !== only) continue;
        const d = this.device(id);
        if (!d) { results[id] = { error: 'device no longer enrolled' }; continue; }
        try {
          const r = await d.restore(cap);
          results[id] = { applied: r.applied.length, unchanged: r.unchanged, skipped: r.skipped, failed: r.failed };
          for (const a of r.applied) changes.push({ device: id, path: a.path, enginePath: a.enginePath, before: a.before, after: a.after });
        } catch (e) {
          results[id] = { error: asDeviceError(e).message };
        }
      }
      if (changes.length) this._record({ actor, label: `recall snapshot "${name}"`, changes });
      const complete = Object.values(results).every((r) => !r.error && !(r.failed?.length) && !(r.skipped?.length));
      return { recalled: name, complete, results };
    }
    if (action === 'delete') return { deleted: this.snapshots.delete(name) };
    throw new DeviceError('invalid', 'snapshot action must be save, list, recall or delete');
  }

  reference({ topic } = {}) {
    return reference(topic, [...this.devices.values()]);
  }

  _record({ actor, label, changes, revert = null }) {
    this.history.push({ id: `h${++this._seq}`, at: new Date().toISOString(), actor, label, changes, ...(revert ? { revert } : {}) });
    if (this.history.length > this.historyLimit) this.history.shift();
  }
}

function changed(c) {
  return c && c.before && c.after && c.before.normalized !== c.after.normalized;
}

function confirmedReadback(change) {
  if (change.reached === false || change.verified === false || change.outcome === 'unknown') return false;
  if (change.verified || change.reached === true) return true;
  // Generic control/preset adapters return their before/after observations without a
  // separate verified flag. A MIDI send receipt is explicitly not device readback.
  return !change.sent && change.after != null && change.after.known !== 'last sent'
    && change.after.known !== 'unknown';
}

function summarize(snap) {
  return {
    name: snap.name,
    at: snap.at,
    devices: Object.fromEntries(Object.entries(snap.devices).map(([id, cap]) => [id, Object.keys(cap.controls).length])),
  };
}

/** Named snapshots in one JSON file (mode 600), or in memory when no file is given. */
export class SnapshotStore {
  constructor(file) {
    this.file = file;
    this.data = null;
  }

  _load() {
    if (this.data) return this.data;
    this.data = {};
    if (this.file) {
      try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return this.data;
  }

  _save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  list() { return Object.values(this._load()).map(summarize); }
  get(name) { return this._load()[name] || null; }
  put(snap) { this._load()[snap.name] = snap; this._save(); }
  delete(name) { const had = name in this._load(); delete this.data[name]; this._save(); return had; }
}
