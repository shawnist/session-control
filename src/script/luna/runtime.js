// Share a LUNA connection and its verified references between script calls.

import { AsyncLocalStorage } from 'node:async_hooks';
import { Luna } from '../../sdk.js';
import { DeviceError } from '../../devices/errors.js';
import { requireCondition } from './errors.js';
import { VerifiedPort } from './verified-port.js';
import { SdkLunaAdapter } from './adapter.js';
import { ScriptReferenceRegistry } from './references.js';
import { ScriptContext } from './context.js';
import { ScriptApi } from './api.js';
import { guardMidi } from './midi-safe.js';

guardMidi(Luna);

/** The running script's scope (see ScriptScope); found by the write hook and reference resolvers. */
export const scriptScopes = new AsyncLocalStorage();

const NORMALIZED_TOLERANCE = 0.001;

function currentContext() {
  const context = scriptScopes.getStore()?.lunaContext;
  requireCondition(context, 'context_closed', 'Target references require an active request context');
  return context;
}

export class LunaHelperRuntime {
  constructor(port) {
    let client;
    this.port = new VerifiedPort(port, {
      receiptLimit: 64, normalizedTolerance: NORMALIZED_TOLERANCE, closeUnderlying: false,
      beforeWrite: async () => { await scriptScopes.getStore()?.lunaContext?.assertCurrent(); },
      afterPost: async (path, data) => { await scriptScopes.getStore()?.lunaContext?.afterCommand(path, data); },
      // Hydrate SDK cells from the verification GET itself (Store.load).
      readback: (path, options) => (client ? client.store.load(path, options) : port.get(path, options)),
    });
    client = new Luna.Client(this.port, 'luna');
    this.client = client;
    this.references = new ScriptReferenceRegistry(client);
    this.adapter = new SdkLunaAdapter(client, { normalizedTolerance: NORMALIZED_TOLERANCE });
    this.api = new ScriptApi(this.adapter, {
      track: async (reference) => (await currentContext().track(reference)).id,
      effect: async (reference) => {
        const effect = await currentContext().effect(reference);
        const binding = this.references.lookup(reference, 'effect');
        return { trackUid: binding.track.uid, slotId: effect.id, pluginId: binding.effect.pluginId, instanceId: binding.effect.instanceId };
      },
    });
  }

  createContext() { return new ScriptContext(this.client, this.references); }

  async close() {
    this.references.dispose();
    await this.adapter.close().catch(() => {}); // the port underneath stays with the device
  }
}

/**
 * Holds the LUNA device's connection for scripts. acquire() returns the runtime for the current
 * connection (a fresh one if the connection was replaced); release() lets it idle out after
 * graceMs once no script holds it.
 */
export class LunaLease {
  constructor(device, { graceMs = 25_000 } = {}) {
    this.device = device;
    this.graceMs = graceMs;
    this.users = 0;
    this.held = null; // { session: Promise<s>, release() }
    this.current = null; // { s, runtime }
    this.timer = null;
  }

  _hold() {
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const session = new Promise((resolve, reject) => {
      this.device.session((s) => { resolve(s); return hold; }).catch(reject);
    });
    const held = { session, release };
    session.catch(() => { if (this.held === held) this.held = null; });
    return held;
  }

  async acquire() {
    clearTimeout(this.timer);
    this.users++;
    try {
      if (!this.held) this.held = this._hold();
      let s = await this.held.session;
      if (!s.port.connected) { // the link dropped while held: take a fresh connection
        this._drop();
        this.held = this._hold();
        s = await this.held.session;
      }
      if (this.current?.s !== s) {
        const old = this.current;
        this.current = { s, runtime: new LunaHelperRuntime(s.port) };
        if (old) old.runtime.close();
      }
      return this.current.runtime;
    } catch (e) {
      this.users--;
      throw e;
    }
  }

  release() {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (this.users === 0) this._drop(); }, this.graceMs);
    this.timer.unref?.();
  }

  _drop() {
    const held = this.held;
    const current = this.current;
    this.held = null;
    this.current = null;
    if (current) current.runtime.close();
    held?.release();
  }

  close() {
    clearTimeout(this.timer);
    this.users = 0;
    this._drop();
  }
}

/**
 * One script's view of LUNA: the runtime is acquired on first use (a script that never touches
 * LUNA never opens it), with a fresh ScriptContext and a receipt checkpoint for its evidence.
 */
export class ScriptScope {
  constructor(lease) {
    this.lease = lease;
    this.lunaContext = null;
    this._luna = null;
  }

  luna() {
    if (!this.lease) return Promise.reject(new DeviceError('unavailable', 'no LUNA device on this connector; LUNA helpers (studio.add, context.*) need one'));
    if (!this._luna) {
      this._luna = this.lease.acquire().then((runtime) => {
        this.runtime = runtime;
        this.checkpoint = runtime.port.checkpoint();
        this.lunaContext = runtime.createContext();
        return runtime;
      });
      this._luna.catch(() => { this._luna = null; });
    }
    return this._luna;
  }

  /** Write-then-verify receipts from this script's LUNA writes (bounded), or null. */
  evidence() {
    if (!this.runtime) return null;
    try {
      const batch = this.runtime.port.receiptsSince(this.checkpoint);
      return JSON.parse(JSON.stringify(batch));
    } catch { return null; }
  }

  finish() {
    const pending = this._luna;
    if (!pending) return;
    this._luna = null;
    // A script that timed out may still be acquiring; release only what it actually got.
    pending.then(() => {
      try { this.lunaContext?.dispose(); } catch {}
      this.lease.release();
    }, () => {});
  }
}
