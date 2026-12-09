// Translate LUNA helper failures into device errors.

import { DeviceError } from '../../devices/errors.js';

function contractCode(code) {
  if (/^(unknown_|no_)/.test(code) || code === 'not_found') return 'not_found';
  if (/timeout/.test(code)) return 'timeout';
  if (code === 'disconnected' || code === 'unavailable') return 'unavailable';
  if (/^(invalid|ambiguous|not_discrete|reference_|unbound_|stale_|slot_|chain_|session_|plugin_|incompatible|unverified|value_mismatch|node_replaced|property_)/.test(code)) return 'invalid';
  return 'internal';
}

export class ActionError extends DeviceError {
  constructor(code, message, effect = 'none') {
    super(contractCode(code), `${code}: ${message}`, { reason: code, effect });
    this.name = 'ActionError';
    this.reason = code;
    this.effect = effect;
  }
}

/** { code, message } with the precise code: the receipt returned by a LUNA operation. */
export function errorInfo(error) {
  if (error instanceof ActionError) return { code: error.reason, message: error.message.slice(error.reason.length + 2) };
  return { code: typeof error?.code === 'string' ? error.code : 'adapter_error', message: error instanceof Error ? error.message : 'Unknown adapter error' };
}

export function requireCondition(condition, code, message) {
  if (!condition) throw new ActionError(code, message);
}
