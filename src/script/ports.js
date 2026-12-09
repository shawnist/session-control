import { DeviceError, asDeviceError } from '../devices/errors.js';

const VERBS = ['get', 'set', 'post'];

export async function runCalls(device, calls) {
  if (!device) throw new DeviceError('not_found', 'no such device on this connector');
  if (!Array.isArray(calls) || calls.length === 0) throw new DeviceError('invalid', 'calls must be a non-empty array');
  if (calls.length > 500) throw new DeviceError('invalid', 'at most 500 calls per batch');
  return device.session(async (s) => Promise.all(calls.map(async (c) => {
    try {
      if (!c || !VERBS.includes(c.verb)) throw new DeviceError('invalid', `verb must be one of ${VERBS.join(', ')}`);
      if (typeof c.path !== 'string' || !c.path.startsWith('/')) throw new DeviceError('invalid', 'path must start with /');
      if (c.path.split('/').includes('..')) throw new DeviceError('invalid', 'path traversal');
      if (c.daemon != null) throw new DeviceError('invalid', 'LUNA has a single engine port');
      const port = s.port;
      let result;
      if (c.verb === 'get') result = await port.get(c.path, c.options);
      else if (c.verb === 'set') result = await port.set(c.path, c.data);
      else result = await port.post(c.path, c.data);
      return { ok: true, result: result ?? null };
    } catch (e) {
      const error = e.requestDiagnostic ? asDeviceError(e) : e;
      return { ok: false, error: { code: error.code || 'internal', message: error.message,
        ...(error.detail?.request ? { detail: { request: error.detail.request } } : {}) } };
    }
  })));
}

/** Raw access to the local LUNA engine, with bounded observations. */
export function localPorts(studio) {
  const device = studio.device('luna');
  if (!device) return Object.freeze({});
  const call = async (verb, path, data, options) => {
    const [row] = await runCalls(device, [{ verb, path, data, options }]);
    if (!row.ok) throw new DeviceError(row.error.code, row.error.message, row.error.detail);
    return row.result;
  };
  return Object.freeze({ luna: Object.freeze({
    get: (path, options) => call('get', path, undefined, options),
    set: (path, data) => call('set', path, data),
    post: (path, data) => call('post', path, data),
    observe: (path, ms = 1000, options = {}) => device.session(async (s) => {
      if (typeof path !== 'string' || !path.startsWith('/') || path.split('/').includes('..')) throw new DeviceError('invalid', 'supply an absolute LUNA engine path');
      const samples = [];
      const start = Date.now();
      const off = s.port.subscribe(path, (m) => samples.push({ t: Date.now() - start, path: m.path, data: m.data }), { recursive: !!options.recursive });
      try { await new Promise((resolve) => setTimeout(resolve, Math.min(10000, Math.max(50, Number(ms) || 1000)))); } finally { off(); }
      return { path, ms: Date.now() - start, samples };
    }),
  }) });
}
