// Error codes and request diagnostics returned to MCP clients.
export const CODES = ['not_found', 'not_allowed', 'unavailable', 'invalid', 'timeout', 'internal', 'not_available'];

export class DeviceError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = CODES.includes(code) ? code : 'internal';
    if (detail !== undefined) this.detail = detail;
  }

  toJSON() {
    return { code: this.code, message: this.message, ...(this.detail !== undefined ? { detail: this.detail } : {}) };
  }
}

/** Map any thrown value to a DeviceError, keeping SDK timeouts and dropped connections distinct. */
export function asDeviceError(e) {
  if (e instanceof DeviceError) return e;
  const code = e?.code;
  if (code === 'timeout' || code === 'request_timeout' || /timed out/i.test(e?.message || '')) {
    return new DeviceError('timeout', e.message, e.requestDiagnostic ? { request: e.requestDiagnostic } : undefined);
  }
  if (code === 'not_running' || code === 'connection_lost' || /cannot reach|not connected|connection/i.test(e?.message || '')) {
    return new DeviceError('unavailable', e.message);
  }
  return new DeviceError('internal', e?.message || String(e));
}
