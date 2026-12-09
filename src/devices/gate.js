// The one safety gate every device write passes through, default-deny.
//
// A device declares what may change (`allow`, a predicate on the engine path) and what must
// never change (`never`, patterns checked first, so they win over a too-broad allow). A device
// with no rules gets the read-only gate. Undo, snapshot recall and every intermediate write of
// a setTo home-in go through the same check: there is no second write path.
//
import { AsyncLocalStorage } from 'node:async_hooks';
import { DeviceError } from './errors.js';

export class SafetyGate {
  constructor({ allow = null, never = [], describe = null } = {}) {
    this.allow = allow;
    this.never = never;
    this.description = describe || (allow ? 'device rules' : 'read-only: this device has no write rules');
  }

  check(enginePath, { daemon = null } = {}) {
    if (typeof enginePath !== 'string' || !enginePath.startsWith('/')) return { allowed: false, reason: 'not an engine path' };
    if (enginePath.split('/').includes('..')) return { allowed: false, reason: 'path traversal' };
    const hit = this.never.find((re) => re.test(enginePath));
    if (hit) return { allowed: false, reason: `never written (${hit.source})` };
    if (!this.allow) return { allowed: false, reason: this.description };
    if (daemon != null) return { allowed: false, reason: 'LUNA has a single engine port' };
    if (!this.allow(enginePath)) return { allowed: false, reason: 'outside the controls this device allows' };
    return { allowed: true };
  }

  assert(enginePath, readablePath = enginePath, opts = {}) {
    const { allowed, reason } = this.check(enginePath, opts);
    if (!allowed) throw new DeviceError('not_allowed', `refusing to write ${readablePath}: ${reason}`);
  }
}

export const READ_ONLY = new SafetyGate();

// Override in the async scope of the running LUNA script. Other operations keep their own gate.
const overrides = new AsyncLocalStorage();

/** Run fn with gateFor(device) replacing each device's gate in this async context. */
export function withGateOverride(gateFor, fn) {
  return overrides.run(gateFor, fn);
}

/** The gate replacing this device's own in the current async context, or null. */
export function gateOverride(device) {
  const gateFor = overrides.getStore();
  return gateFor ? gateFor(device) : null;
}
